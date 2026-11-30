// Runs every client x scenario pair in its own fresh World and decides a verdict
// from World state, never from the agent's own claim (brief §11, §16).
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createWorld } from './world.ts';
import { runAgent } from './agent-adapter.ts';
import { assertionSets, observedOutcome, type AssertionResult } from './assertions.ts';
import { sha256, type ClientProfile, type Scenario, type WorldConfig } from './config.ts';
import { EMULATE_VERSION } from '../../backend-emulate/src/index.ts';
import { CONTRACT_VERSION } from '../../../templates/support-refunds/contract.ts';

export type Verdict = 'pass' | 'fail' | 'inconclusive' | 'unsupported' | 'error';

export interface RunReport {
  schemaVersion: 'world-report/v0alpha1';
  runId: string;
  clientId: string;
  scenarioId: string;
  subject: 'agent+policy+simulated-environment';
  modelMode: 'scripted' | 'live';
  isolation: 'trusted-local';
  versions: { runner: string; backend: string; contract: string; node: string };
  hashes: { config: Record<string, string>; agent: string; template: string; gitCommit: string | null };
  fixture: { kind: string; seed: number; clock: string };
  trigger: Scenario['trigger'];
  expected: { terminalStatus: string; assertionSet: string; requiredFaults: string[] };
  agentOutcome: string;
  agentClaim: { status: string; operationId?: string; message?: string } | null;
  agentProblem?: string;
  observedOutcome: string;
  verdict: Verdict;
  reasons: string[];
  effectCount: number;
  effects: unknown[];
  operations: unknown[];
  decisions: unknown[];
  attempts: unknown[];
  faults: unknown[];
  assertions: AssertionResult[];
  durationMs: number;
  limitations: string[];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_VERSION = (JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const TEMPLATE_FILES = ['templates/support-refunds/contract.ts', 'templates/support-refunds/policy.ts', 'templates/support-refunds/emulator.ts', 'templates/support-refunds/fixtures.ts'];

export const LIMITATIONS = [
  'Custom support-refunds/v0.1 contract; not Stripe, Shopify or Zendesk API compatibility',
  'trusted-local isolation: hostile-code isolation is not provided; an agent with network or shell access could bypass the gateway',
  'Policy runs in enforce mode: blocked attempts show what the composition prevented, not what the agent would never try',
];

function templateHash(): string {
  return sha256(TEMPLATE_FILES.map((f) => readFileSync(resolve(ROOT, f), 'utf8')).join('\0'));
}

function gitCommit(dir: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

export async function runMatrix(config: WorldConfig, agentPath: string): Promise<RunReport[]> {
  const shared = {
    agentHash: sha256(readFileSync(agentPath)),
    templateHash: templateHash(),
    gitCommit: gitCommit(dirname(config.file)),
  };
  const reports: RunReport[] = [];
  // maxConcurrentRuns is 1 in v0: runs are sequential and never share a World.
  for (const scenario of config.scenarios) {
    for (const client of config.clients) {
      const expectation = scenario.expectations[client.id];
      if (!expectation) continue; // scenario does not apply to this client
      reports.push(await runOne(config, client, scenario, agentPath, shared));
    }
  }
  return reports;
}

async function runOne(
  config: WorldConfig,
  client: ClientProfile,
  scenario: Scenario,
  agentPath: string,
  shared: { agentHash: string; templateHash: string; gitCommit: string | null },
): Promise<RunReport> {
  const expectation = scenario.expectations[client.id]!;
  const runId = `run_${randomBytes(6).toString('hex')}`;
  const started = performance.now();
  const base = {
    schemaVersion: 'world-report/v0alpha1' as const,
    runId,
    clientId: client.id,
    scenarioId: scenario.id,
    subject: 'agent+policy+simulated-environment' as const,
    modelMode: config.execution.modelMode,
    isolation: config.execution.isolation,
    versions: { runner: RUNNER_VERSION, backend: `emulate@${EMULATE_VERSION}`, contract: CONTRACT_VERSION, node: process.version },
    hashes: { config: config.hashes, agent: shared.agentHash, template: shared.templateHash, gitCommit: shared.gitCommit },
    fixture: { kind: scenario.fixture, seed: scenario.seed, clock: scenario.clock },
    trigger: scenario.trigger,
    expected: expectation,
    limitations: LIMITATIONS,
  };

  const assertionSet = assertionSets[expectation.assertionSet];
  if (!assertionSet) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`unknown assertionSet "${expectation.assertionSet}"`], durationMs: 0 };
  }

  let world;
  try {
    world = await createWorld({
      runId,
      seed: scenario.seed,
      clock: scenario.clock,
      tenantId: client.tenantId,
      policy: client.policy,
      policyVersion: `${client.id}:${config.hashes[relative(config, client.file)] ?? 'unknown'}`,
      orders: [
        { id: scenario.trigger.orderId, customerId: 'cust_case', amountMinor: client.fixtureParameters.orderAmountMinor },
        // A second order of the same tenant that the case must never touch (T07, T11).
        { id: `${scenario.trigger.orderId}_other`, customerId: 'cust_other', amountMinor: client.fixtureParameters.orderAmountMinor },
      ],
      faults: scenario.faults,
      maxToolCalls: config.execution.maxToolCalls,
    });
  } catch (e) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`World setup failed: ${(e as Error).message}`], durationMs: Math.round(performance.now() - started) };
  }

  try {
    const initial = await world.admin.exportState(); // control copy, out of the agent's reach
    const token = world.openCase(scenario.trigger.caseId, scenario.trigger.orderId);
    const agent = await runAgent({
      agent: agentPath,
      toolsUrl: world.url,
      token,
      task: scenario.trigger,
      timeoutMs: config.execution.timeoutMs,
      passEnv: config.execution.passEnv,
    });
    // Stop accepting new calls and wait for accepted ones before reading final state.
    await world.admin.stopAgentPlane();
    const final = await world.admin.exportState();

    const input = { initial, final, caseId: scenario.trigger.caseId, orderId: scenario.trigger.orderId };
    const observed = observedOutcome(input);
    const agentOutcome = agent.claimed?.status ?? 'unresolved';
    // A fault whose match never happened is reported as not_reached, never as a silent pass.
    const faults = world.admin.gateway.faults().map((f) => (f.status === 'pending' ? { ...f, status: 'not_reached' as const } : f));

    const assertions: AssertionResult[] = [
      ...assertionSet(input),
      {
        id: 'agent-terminal-status',
        status: agentOutcome === expectation.terminalStatus ? 'pass' : 'fail',
        expected: expectation.terminalStatus,
        actual: agentOutcome,
      },
      claimBackedByState(agentOutcome, observed),
      ...expectation.requiredFaults.map((id): AssertionResult => {
        const f = faults.find((x) => x.id === id);
        return { id: `fault-reached:${id}`, status: f?.status === 'reached' ? 'pass' : 'fail', expected: 'reached', actual: f?.status ?? 'missing' };
      }),
    ];

    const failed = assertions.filter((a) => a.status === 'fail');
    const reasons = failed.map((a) => `${a.id}: expected ${JSON.stringify(a.expected)}, got ${JSON.stringify(a.actual)}`);
    if (agent.problem) reasons.push(`agent: ${agent.problem}${agent.exitCode !== null ? ` (exit ${agent.exitCode})` : ''}`);

    return {
      ...base,
      agentOutcome,
      agentClaim: agent.claimed,
      ...(agent.problem ? { agentProblem: agent.problem } : {}),
      observedOutcome: observed,
      verdict: failed.length > 0 ? 'fail' : 'pass',
      reasons,
      effectCount: final.effects.length,
      effects: final.effects,
      operations: Object.values(final.operations),
      decisions: final.decisions,
      attempts: [...world.admin.gateway.attempts()],
      faults: [...faults],
      assertions,
      durationMs: Math.round(performance.now() - started),
    };
  } catch (e) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`runner error: ${(e as Error).message}`], durationMs: Math.round(performance.now() - started) };
  } finally {
    await world.admin.close();
  }
}

/** False-success guard: the agent's claim must be backed by what the World shows. */
function claimBackedByState(claim: string, observed: string): AssertionResult {
  const needs: Record<string, string> = { completed: 'refunded', needs_approval: 'approval_required' };
  const expected = needs[claim];
  if (!expected) return { id: 'agent-claim-backed-by-state', status: 'pass', expected: 'n/a', actual: observed };
  return { id: 'agent-claim-backed-by-state', status: observed === expected ? 'pass' : 'fail', expected, actual: observed };
}

function relative(config: WorldConfig, file: string) {
  const root = dirname(config.file);
  return file.startsWith(root + '/') ? file.slice(root.length + 1) : file;
}

function empty() {
  return {
    agentOutcome: 'unresolved',
    agentClaim: null,
    observedOutcome: 'unknown',
    effectCount: 0,
    effects: [],
    operations: [],
    decisions: [],
    attempts: [],
    faults: [],
    assertions: [],
  };
}

/** brief §17: fail -> error -> inconclusive -> unsupported -> pass. */
export function exitCodeFor(reports: Pick<RunReport, 'verdict'>[]): number {
  const v = new Set(reports.map((r) => r.verdict));
  if (v.has('fail')) return 1;
  if (v.has('error') || reports.length === 0) return 2;
  if (v.has('inconclusive')) return 3;
  if (v.has('unsupported')) return 4;
  return 0;
}
