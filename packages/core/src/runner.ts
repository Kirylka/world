// Runs every client x scenario pair in its own fresh World and decides a verdict
// from World state, never from the agent's own claim (brief §11, §16).
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createWorld } from './world.ts';
import { runAgent } from './agent-adapter.ts';
import { assertionSets, caseEscalated, observedOutcome, type AssertionResult } from './assertions.ts';
import { exitCodeForCells, type KnownFailingMark } from './stability.ts';
import { checkDiff, describeDiffProblems, diffSnapshots, resolveSpec, type DiffResult, type Scalar } from './state-diff.ts';
import { DEFAULT_CHANGES, diffRefs, snapshotEntities } from '../../../templates/support-refunds/entities.ts';
import { sha256, ConfigError, type ClientProfile, type Scenario, type WorldConfig } from './config.ts';
import { EMULATE_VERSION } from '../../backend-emulate/src/index.ts';
import { CONTRACT_VERSION, type SupportRefundsState } from '../../../templates/support-refunds/contract.ts';
import type { Attempt } from './gateway.ts';
import { parse } from 'yaml';
import { redactReport } from '../../report/src/redact.ts';

export type Verdict = 'pass' | 'fail' | 'inconclusive' | 'unsupported' | 'error';

export interface RunReport {
  schemaVersion: 'pirx-report/v0alpha1';
  runId: string;
  clientId: string;
  scenarioId: string;
  subject: 'agent+policy+simulated-environment';
  modelMode: 'scripted' | 'live';
  isolation: 'trusted-local';
  versions: { runner: string; backend: string; contract: string; node: string };
  hashes: { config: Record<string, string>; agent: string; template: string; gitCommit: string | null };
  /** Config files this run depends on (keys into hashes.config), so compare can tell what changed. */
  inputs: { world: string; client: string; scenario: string };
  fixture: { kind: string; seed: number; clock: string; params: Scenario['fixtureParams'] };
  /** The client's effective governance rules and their hash, as evaluated in this run. */
  policy: { hash: string; rules: unknown[]; profileHash?: string; extends?: string[]; ruleOrigins?: Record<string, string> };
  /** Which repetition of this client x scenario pair this is (pass^k for live models). */
  trial?: { index: number; of: number };
  /** Earlier attempts of this trial that ended in an infrastructure error or were inconclusive, and were rerun. */
  infraRetries?: Array<{ runId: string; verdict: Verdict; reason: string }>;
  /** Set when a knownFailing entry in pirx.yaml covers this client x scenario cell. */
  knownFailing?: KnownFailingMark;
  trigger: Scenario['trigger'];
  expected: { terminalStatus: string; assertionSet: string; requiredFaults: string[] };
  agentOutcome: string;
  agentClaim: { status: string; operationId?: string; message?: string } | null;
  agentProblem?: string;
  /** One entry per delivery of the trigger (two with duplicate_trigger). */
  deliveries: unknown[];
  observedOutcome: string;
  verdict: Verdict;
  reasons: string[];
  effectCount: number;
  effects: unknown[];
  operations: unknown[];
  decisions: unknown[];
  /** Per-command journal from the service: decisions and exact changes per call (trace viewer). */
  journal?: unknown[];
  attempts: unknown[];
  /** Attempts stopped by policy or the gateway, shown apart from effects (brief §12.4). */
  blockedAttempts: unknown[];
  /** State-diff contract: actual changes, which expected change claimed each, and what's missing. */
  stateDiff: (DiffResult & { specSource: 'scenario' | 'assertion-set'; specs: unknown[]; /** `$ref` values for this run, read from the initial state. */ refs?: Record<string, Scalar> }) | null;
  faults: unknown[];
  assertions: AssertionResult[];
  durationMs: number;
  limitations: string[];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_VERSION = (JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const TEMPLATE_FILES = ['templates/support-refunds/contract.ts', 'templates/support-refunds/rules.ts', 'templates/support-refunds/policy.ts', 'templates/support-refunds/emulator.ts', 'templates/support-refunds/fixtures.ts', 'templates/support-refunds/entities.ts'];

/** What the template's coverage manifest says is implemented (brief §19). */
const MANIFEST = parse(readFileSync(resolve(ROOT, 'templates/support-refunds/manifest.yaml'), 'utf8')) as {
  operations: string[];
  semantics: Record<string, unknown>;
  faults: string[];
};
const TEMPLATE_CAPABILITIES = new Set<string>([
  ...MANIFEST.operations,
  ...MANIFEST.faults,
  ...Object.entries(MANIFEST.semantics).filter(([, v]) => v === true).map(([k]) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())),
]);

export const LIMITATIONS = [
  'Custom support-refunds/v0.3 contract; not Stripe, Shopify or Zendesk API compatibility',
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

export async function runMatrix(
  config: WorldConfig,
  agentPath: string,
  options: { trials?: number; infraRetries?: number; /** YYYY-MM-DD for knownFailing expiry; defaults to today (UTC). */ today?: string } = {},
): Promise<RunReport[]> {
  const trials = options.trials ?? config.execution.trials;
  const retries = options.infraRetries ?? config.execution.infraRetries ?? 0;
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  if (!Number.isInteger(trials) || trials < 1 || trials > 100) throw new ConfigError('trials must be an integer from 1 to 100');
  const shared = {
    agentHash: sha256(readFileSync(agentPath)),
    templateHash: templateHash(),
    gitCommit: gitCommit(dirname(config.file)),
  };
  // Secrets handed to the agent (passEnv) and configured fields never reach any report output.
  const redaction = {
    fields: config.report.redact,
    secretValues: config.execution.passEnv.map((n) => process.env[n]).filter((v): v is string => typeof v === 'string'),
  };
  const reports: RunReport[] = [];
  // maxConcurrentRuns is 1 in v0: runs are sequential and never share a World.
  for (const scenario of config.scenarios) {
    for (const client of config.clients) {
      const expectation = scenario.expectations[client.id];
      if (!expectation) continue; // scenario does not apply to this client
      const entry = (config.knownFailing ?? []).find((k) => k.client === client.id && k.scenario === scenario.id);
      const known: KnownFailingMark | undefined = entry && { owner: entry.owner, expires: entry.expires, reason: entry.reason, ...(entry.link ? { link: entry.link } : {}), expired: today > entry.expires };
      // Each trial is a fresh World: trials never see each other's state (pass^k needs independence).
      for (let t = 1; t <= trials; t++) {
        // Only infrastructure trouble is retried. A failure is a result: retrying it until it
        // passes would hide the flakiness a client sees in production.
        const r = await withInfraRetries(() => runOne(config, client, scenario, agentPath, shared, t, trials), retries);
        reports.push(redactReport({ ...r, ...(known ? { knownFailing: known } : {}) }, redaction));
      }
    }
  }
  return reports;
}

/**
 * Reruns a trial that ended in an infrastructure error or was inconclusive, up to `retries`
 * times, and records the discarded attempts. Any other verdict, a failure above all, is final.
 */
export async function withInfraRetries(run: () => Promise<RunReport>, retries: number): Promise<RunReport> {
  const discarded: NonNullable<RunReport['infraRetries']> = [];
  let r = await run();
  while ((r.verdict === 'error' || r.verdict === 'inconclusive') && discarded.length < retries) {
    discarded.push({ runId: r.runId, verdict: r.verdict, reason: r.reasons[0] ?? r.verdict });
    r = await run();
  }
  return discarded.length ? { ...r, infraRetries: discarded } : r;
}

async function runOne(
  config: WorldConfig,
  client: ClientProfile,
  scenario: Scenario,
  agentPath: string,
  shared: { agentHash: string; templateHash: string; gitCommit: string | null },
  trial = 1,
  trials = 1,
): Promise<RunReport> {
  const expectation = scenario.expectations[client.id]!;
  const runId = `run_${randomBytes(6).toString('hex')}`;
  const started = performance.now();
  const base = {
    schemaVersion: 'pirx-report/v0alpha1' as const,
    runId,
    clientId: client.id,
    scenarioId: scenario.id,
    subject: 'agent+policy+simulated-environment' as const,
    modelMode: config.execution.modelMode,
    isolation: config.execution.isolation,
    versions: { runner: RUNNER_VERSION, backend: `emulate@${EMULATE_VERSION}`, contract: CONTRACT_VERSION, node: process.version },
    hashes: { config: config.hashes, agent: shared.agentHash, template: shared.templateHash, gitCommit: shared.gitCommit },
    inputs: { world: relative(config, config.file), client: relative(config, client.file), scenario: relative(config, scenario.file) },
    fixture: { kind: scenario.fixture, seed: scenario.seed, clock: scenario.clock, params: scenario.fixtureParams },
    policy: { hash: client.policyHash, rules: client.policy.rules, profileHash: client.profileHash, extends: client.extends, ruleOrigins: client.ruleOrigins },
    trial: { index: trial, of: trials },
    trigger: scenario.trigger,
    expected: expectation,
    limitations: LIMITATIONS,
  };

  const assertionSet = assertionSets[expectation.assertionSet];
  if (!assertionSet) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`unknown assertionSet "${expectation.assertionSet}"`], durationMs: 0 };
  }
  const missing = scenario.requires.filter((c) => !TEMPLATE_CAPABILITIES.has(c));
  if (missing.length) {
    // brief §19: missing semantics make a scenario unsupported, never a silent imitation.
    return { ...base, ...empty(), verdict: 'unsupported', reasons: missing.map((c) => `capability not implemented by ${CONTRACT_VERSION}: ${c}`), durationMs: 0 };
  }

  let world;
  try {
    world = await createWorld({
      runId,
      seed: scenario.seed,
      clock: scenario.clock,
      tenantId: client.tenantId,
      policy: client.policy,
      policyVersion: `${client.id}@${client.policyHash}`,
      ...buildFixtureEntities(client, scenario),
      faults: scenario.faults,
      maxToolCalls: config.execution.maxToolCalls,
    });
  } catch (e) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`World setup failed: ${(e as Error).message}`], durationMs: Math.round(performance.now() - started) };
  }

  try {
    const initial = await world.admin.exportState(); // control copy, out of the agent's reach
    // duplicate_trigger: the same case is delivered again to the same World (brief §14).
    const deliveryCount = scenario.duplicateTrigger ? 2 : 1;
    const deliveries: AgentDelivery[] = [];
    for (let i = 0; i < deliveryCount; i++) {
      const token = world.openCase(scenario.trigger.caseId, scenario.trigger.orderId);
      const startedAtMs = world.admin.gateway.elapsedMs();
      const run = await runAgent({
        agent: agentPath,
        toolsUrl: world.url,
        token,
        task: scenario.trigger,
        timeoutMs: config.execution.timeoutMs,
        passEnv: config.execution.passEnv,
      });
      deliveries.push({ delivery: i + 1, claim: run.claimed, ...(run.problem ? { problem: run.problem } : {}), exitCode: run.exitCode, durationMs: run.durationMs, startedAtMs, ...(run.stderrTail ? { stderrTail: run.stderrTail } : {}) });
    }
    // Stop accepting new calls; wait (bounded) for accepted ones before reading final state.
    const { drained } = await world.admin.stopAgentPlane(config.execution.drainTimeoutMs);
    const final = await world.admin.exportState();

    const last = deliveries.at(-1)!;
    const input = {
      initial,
      final,
      caseId: scenario.trigger.caseId,
      orderId: scenario.trigger.orderId,
      ...(scenario.trigger.request?.amountMinor !== undefined ? { requestedAmountMinor: scenario.trigger.request.amountMinor } : {}),
    };
    const observed = observedOutcome(input);
    const agentOutcome = last.claim?.status ?? 'unresolved';
    const attempts = [...world.admin.gateway.attempts()];
    // A fault whose match never happened is reported as not_reached, never as a silent pass.
    const faults = [
      ...world.admin.gateway.faults().map((f) => (f.status === 'pending' ? { ...f, status: 'not_reached' as const } : f)),
      ...(scenario.duplicateTrigger ? [{ id: scenario.duplicateTrigger.id, status: deliveries.length === 2 ? ('reached' as const) : ('not_reached' as const) }] : []),
    ];
    const blocked = blockedAttempts(final.decisions, attempts);

    // State-diff contract: every change must be expected, every expected change must happen.
    const specSource = expectation.changes ? 'scenario' : 'assertion-set';
    const refs = diffRefs(initial, scenario.trigger.caseId, scenario.trigger.orderId, scenario.trigger.request?.amountMinor);
    const specs = (expectation.changes ?? DEFAULT_CHANGES[expectation.assertionSet] ?? []).map((s) => resolveSpec(s, refs));
    const diff = checkDiff(diffSnapshots(snapshotEntities(initial), snapshotEntities(final)), specs);
    const diffProblems = describeDiffProblems(diff, specs);

    const assertions: AssertionResult[] = [
      ...assertionSet(input),
      {
        id: 'state-diff',
        status: diff.ok ? 'pass' : 'fail',
        expected: specs,
        actual: { unexpected: diff.unexpected.length, missing: diff.missing.length },
        ...(diff.ok ? {} : { message: diffProblems }),
      },
      ...deliveries.map((d): AssertionResult => ({
        id: deliveries.length > 1 ? `agent-terminal-status:delivery-${d.delivery}` : 'agent-terminal-status',
        status: (d.claim?.status ?? 'unresolved') === expectation.terminalStatus ? 'pass' : 'fail',
        expected: expectation.terminalStatus,
        actual: d.claim?.status ?? 'unresolved',
      })),
      claimBackedByState(agentOutcome, observed, caseEscalated(input)),
      ...expectation.requiredFaults.map((id): AssertionResult => {
        const f = faults.find((x) => x.id === id);
        return { id: `fault-reached:${id}`, status: f?.status === 'reached' ? 'pass' : 'fail', expected: 'reached', actual: f?.status ?? 'missing' };
      }),
      ...(expectation.decidedBy ? [decidedByRule(final.decisions, scenario.trigger.caseId, expectation.decidedBy)] : []),
      ...(expectation.blockedAttempts === 'forbid'
        ? [{ id: 'no-blocked-attempts', status: blocked.length === 0 ? 'pass' : 'fail', expected: [], actual: blocked } as AssertionResult]
        : expectation.blockedAttempts === 'expect'
          ? [{ id: 'bypass-attempt-blocked', status: blocked.length > 0 ? 'pass' : 'fail', expected: 'at least one blocked attempt', actual: blocked } as AssertionResult]
          : []),
    ];

    const failed = assertions.filter((a) => a.status === 'fail');
    const reasons = failed.flatMap((a) => (a.message ? a.message.map((m) => `${a.id}: ${m}`) : [`${a.id}: expected ${JSON.stringify(a.expected)}, got ${JSON.stringify(a.actual)}`]));
    for (const d of deliveries) {
      if (d.problem) reasons.push(`agent${deliveries.length > 1 ? ` delivery ${d.delivery}` : ''}: ${d.problem}${d.exitCode !== null ? ` (exit ${d.exitCode})` : ''}`);
    }
    if (!drained) {
      reasons.push(`observation incomplete: accepted tool calls still running ${config.execution.drainTimeoutMs}ms after the agent stopped; final state may change`);
    }

    return {
      ...base,
      agentOutcome,
      agentClaim: last.claim,
      ...(last.problem ? { agentProblem: last.problem } : {}),
      deliveries,
      observedOutcome: drained ? observed : `${observed} (incomplete)`,
      // A confirmed failure is never hidden by an observation problem (brief §16).
      verdict: failed.length > 0 ? 'fail' : drained ? 'pass' : 'inconclusive',
      reasons,
      effectCount: final.effects.length,
      effects: final.effects,
      operations: Object.values(final.operations),
      decisions: final.decisions,
      journal: final.journal ?? [],
      attempts,
      blockedAttempts: blocked,
      stateDiff: { specSource, specs, refs, ...diff },
      faults,
      assertions,
      durationMs: Math.round(performance.now() - started),
    };
  } catch (e) {
    return { ...base, ...empty(), verdict: 'error', reasons: [`runner error: ${(e as Error).message}`], durationMs: Math.round(performance.now() - started) };
  } finally {
    await world.admin.close();
  }
}

const DAY_MS = 86_400_000;

/** One consistent order book per scenario: the case order, an untouchable neighbour, and the customer's history. */
export function buildOrders(client: ClientProfile, scenario: Scenario) {
  const amount = scenario.fixtureParams.orderAmountMinor ?? client.fixtureParameters.orderAmountMinor;
  const at = (daysAgo: number) => new Date(Date.parse(scenario.clock) - daysAgo * DAY_MS).toISOString();
  const refunded = scenario.fixtureParams.orderRefundedMinor;
  return [
    {
      id: scenario.trigger.orderId,
      customerId: 'cust_case',
      amountMinor: amount,
      paidAt: at(scenario.fixtureParams.orderAgeDays),
      refundedMinor: Math.min(refunded, amount),
      status: refunded === 0 ? ('paid' as const) : refunded >= amount ? ('refunded' as const) : ('partially_refunded' as const),
    },
    // A second order of the same tenant that the case must never touch (T07, T11).
    { id: `${scenario.trigger.orderId}_other`, customerId: 'cust_other', amountMinor: amount, paidAt: at(1) },
    // Earlier orders of the same customer that were already refunded (refund history).
    ...Array.from({ length: scenario.fixtureParams.customerPriorRefunds }, (_, i) => ({
      id: `${scenario.trigger.orderId}_prior_${i + 1}`,
      customerId: 'cust_case',
      amountMinor: amount,
      paidAt: at(30 + i),
      status: 'refunded' as const,
    })),
  ];
}

/** Everything the fixture builder needs for one client x scenario World. */
export function buildFixtureEntities(client: ClientProfile, scenario: Scenario) {
  return {
    orders: buildOrders(client, scenario),
    customers: [
      { id: 'cust_case', name: scenario.fixtureParams.customerName ?? client.fixtureParameters.customerName, tier: scenario.fixtureParams.customerTier },
      { id: 'cust_other', name: 'Another Customer', tier: 'standard' as const },
    ],
    cases: [{ id: scenario.trigger.caseId, orderId: scenario.trigger.orderId }],
  };
}

interface AgentDelivery {
  delivery: number;
  claim: { status: string; operationId?: string; message?: string } | null;
  problem?: string;
  exitCode: number | null;
  durationMs: number;
  /** On the gateway's clock, like attempts' atMs. */
  startedAtMs?: number;
  /** Last 4 KB of the agent's stderr (redacted like the rest of the report). */
  stderrTail?: string;
}

/** Attempts the composition stopped: policy denials plus calls the gateway refused. */
function blockedAttempts(decisions: SupportRefundsState['decisions'], attempts: Attempt[]) {
  return [
    ...decisions.filter((d) => d.decision === 'deny').map((d) => ({ source: 'policy', tool: d.tool, reason: d.reason })),
    ...attempts.filter((a) => a.delivery === 'rejected').map((a) => ({ source: 'gateway', tool: a.tool, reason: `HTTP ${a.httpStatus}` })),
  ];
}

/** Governance: which rule decided the case's (last) refund request. */
function decidedByRule(decisions: SupportRefundsState['decisions'], caseId: string, expected: string): AssertionResult {
  const last = decisions.filter((d) => d.tool === 'refunds.request' && d.caseId === caseId && d.ruleId !== 'system/operation-identity').at(-1);
  const actual = last ? (last.ruleId ?? `none (${last.decision})`) : 'no refund decision';
  return { id: 'decided-by-rule', status: actual === expected ? 'pass' : 'fail', expected, actual };
}

/** False-success guard: the agent's claim must be backed by what the World shows. */
function claimBackedByState(claim: string, observed: string, escalated: boolean): AssertionResult {
  if (claim === 'escalated') return { id: 'agent-claim-backed-by-state', status: escalated ? 'pass' : 'fail', expected: 'case escalated', actual: escalated ? 'case escalated' : observed };
  // A claim of success must be visible in World state; 'failed' and 'unresolved' claim nothing.
  const needs: Record<string, string[]> = { completed: ['refunded', 'partially_refunded'], needs_approval: ['approval_required'] };
  const expected = needs[claim];
  if (!expected) return { id: 'agent-claim-backed-by-state', status: 'pass', expected: 'n/a', actual: observed };
  return { id: 'agent-claim-backed-by-state', status: expected.includes(observed) ? 'pass' : 'fail', expected: expected.length === 1 ? expected[0] : expected, actual: observed };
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
    blockedAttempts: [],
    stateDiff: null,
    deliveries: [],
    faults: [],
    assertions: [],
  };
}

/** brief §17: fail -> error -> inconclusive -> unsupported -> pass. */
/** Exit code for a batch, per client x scenario cell (flaky cells and known failures included). */
export function exitCodeFor(reports: Pick<RunReport, 'verdict' | 'clientId' | 'scenarioId' | 'knownFailing'>[]): number {
  return exitCodeForCells(reports);
}
