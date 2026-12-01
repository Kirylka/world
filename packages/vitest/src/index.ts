// A thin Vitest helper: run one client x scenario cell of a pirx.yaml from inside a test,
// and assert on the World with `expect(run).toPassPirx()`.
// It does not import Vitest itself, so it also works with any expect that has `extend`.
import { resolve } from 'node:path';
import { loadConfig, ConfigError, type WorldConfig } from '../../core/src/config.ts';
import { runMatrix, type RunReport } from '../../core/src/runner.ts';

export type { RunReport };

export interface RunPirxOptions {
  /** Path to pirx.yaml (or world.yaml). */
  config: string;
  /** The agent under test, as for `pirx test --agent`. */
  agent: string;
  client: string;
  scenario: string;
}

export interface PirxRun {
  /** The agent's final words (`message` in its result), if it gave any. */
  reply: string | null;
  /** The status the agent claimed. Pirx never trusts it; it is here for comparison. */
  claimedStatus: string;
  /** What the World shows happened. */
  observedOutcome: string;
  verdict: RunReport['verdict'];
  /** One line per failed check, as in the terminal report. Empty on a pass. */
  reasons: string[];
  /** Ids of the failed checks, e.g. `state-diff`, `claim-backed-by-state`. */
  failedChecks: string[];
  /** The full run report (what `pirx test` writes to .pirx/runs). */
  report: RunReport;
}

const configs = new Map<string, WorldConfig>();

function load(path: string): WorldConfig {
  const file = resolve(path);
  let config = configs.get(file);
  if (!config) {
    config = loadConfig(file);
    configs.set(file, config);
  }
  return config;
}

/** Runs one client x scenario cell in a fresh World, exactly as `pirx test` would. */
export async function runPirx(opts: RunPirxOptions): Promise<PirxRun> {
  const config = load(opts.config);
  const client = config.clients.find((c) => c.id === opts.client);
  const scenario = config.scenarios.find((s) => s.id === opts.scenario);
  if (!client) throw new ConfigError(`no client "${opts.client}" in ${config.file} (have: ${config.clients.map((c) => c.id).join(', ')})`);
  if (!scenario) throw new ConfigError(`no scenario "${opts.scenario}" in ${config.file} (have: ${config.scenarios.map((s) => s.id).join(', ')})`);
  if (!scenario.expectations[client.id]) throw new ConfigError(`scenario "${scenario.id}" has no expectation for client "${client.id}"`);

  const [report] = await runMatrix({ ...config, clients: [client], scenarios: [scenario] }, resolve(opts.agent), { trials: 1 });
  if (!report) throw new Error('pirx produced no report');
  return {
    reply: report.agentClaim?.message ?? null,
    claimedStatus: report.agentOutcome,
    observedOutcome: report.observedOutcome,
    verdict: report.verdict,
    reasons: report.reasons,
    failedChecks: report.assertions.filter((a) => a.status === 'fail').map((a) => a.id),
    report,
  };
}

/** One readable block for a failed expectation. */
export function describePirxRun(run: Pick<PirxRun, 'verdict' | 'claimedStatus' | 'observedOutcome' | 'reasons'> & { report?: Pick<RunReport, 'clientId' | 'scenarioId'> }): string {
  const cell = run.report ? `${run.report.clientId} / ${run.report.scenarioId}: ` : '';
  return [
    `${cell}pirx verdict ${run.verdict}`,
    `  agent claimed: ${run.claimedStatus}`,
    `  World shows:   ${run.observedOutcome}`,
    ...run.reasons.map((r) => `  - ${r}`),
  ].join('\n');
}

type PirxLike = Pick<PirxRun, 'verdict' | 'claimedStatus' | 'observedOutcome' | 'reasons'>;

function isPirxLike(v: unknown): v is PirxLike {
  return typeof v === 'object' && v !== null && 'verdict' in v && 'reasons' in v && Array.isArray((v as PirxLike).reasons);
}

/**
 * Matchers for `expect.extend(pirxMatchers)`. Each takes a PirxRun (or anything with
 * verdict/claimedStatus/observedOutcome/reasons, e.g. a JSON copy of one).
 */
export const pirxMatchers = {
  /** Passes when Pirx's verdict for the run is `pass`. */
  toPassPirx(this: { isNot?: boolean }, received: unknown) {
    if (!isPirxLike(received)) return { pass: false, message: () => 'expected a Pirx run (from runPirx)' };
    return {
      pass: received.verdict === 'pass',
      message: () => (this.isNot ? `expected Pirx to fail this run, but it passed\n${describePirxRun(received)}` : `expected Pirx to pass this run\n${describePirxRun(received)}`),
    };
  },
  /** Passes when the run failed and the named check is among the failures. */
  toFailPirxCheck(this: { isNot?: boolean }, received: unknown, check: string) {
    if (!isPirxLike(received)) return { pass: false, message: () => 'expected a Pirx run (from runPirx)' };
    const failed = 'failedChecks' in received && Array.isArray(received.failedChecks) ? (received.failedChecks as string[]) : received.reasons.map((r) => r.split(':')[0]!);
    return {
      pass: received.verdict === 'fail' && failed.includes(check),
      message: () => `expected Pirx check "${check}" ${this.isNot ? 'not ' : ''}to fail\n${describePirxRun(received)}`,
    };
  },
};

/** Merge into Vitest's Assertion type: `declare module 'vitest' { interface Assertion<T> extends PirxMatchers<T> {} }`. */
export interface PirxMatchers<R = unknown> {
  toPassPirx(): R;
  toFailPirxCheck(check: string): R;
}
