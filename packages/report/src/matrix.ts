// Agency view: clients x scenarios, and pass^k over repeated trials (idea from τ²-bench).
//
// pass^k is the chance that ALL of k independent trials of a pair pass. From n trials with
// c passes, the unbiased estimate is C(c, k) / C(n, k). pass^1 is the plain pass rate; a
// flaky agent drops quickly as k grows, which is what a client cares about in production.
import type { RunReport, Verdict } from '../../core/src/runner.ts';
import { judgeCell, type CellOutcome, type KnownFailingMark, type Stability } from '../../core/src/stability.ts';

export interface PairStats {
  key: string;
  clientId: string;
  scenarioId: string;
  trials: number;
  passes: number;
  /** Worst verdict over all trials (fail > error > inconclusive > unsupported > pass). */
  verdict: Verdict;
  /** passHatK[k - 1] = pass^k estimate, for k = 1..trials. */
  passHatK: number[];
  runIds: string[];
  /** stable-pass, stable-fail or flaky over the trials (errors don't count either way). */
  stability: Stability;
  /** What the cell means for the build, knownFailing entries included. */
  outcome: CellOutcome;
  known?: KnownFailingMark;
  alerts: string[];
  /** Trials rerun after an infrastructure error or an inconclusive run. */
  infraRetries: number;
}

const WORST: Verdict[] = ['fail', 'error', 'inconclusive', 'unsupported', 'pass'];

export function worstVerdict(vs: Verdict[]): Verdict {
  for (const v of WORST) if (vs.includes(v)) return v;
  return 'pass';
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

export function passHatK(n: number, c: number, k: number): number {
  if (k < 1 || k > n) throw new RangeError(`k must be in 1..${n}`);
  return choose(c, k) / choose(n, k);
}

export function aggregatePairs(reports: RunReport[]): PairStats[] {
  const groups = new Map<string, RunReport[]>();
  for (const r of reports) {
    const k = `${r.clientId}/${r.scenarioId}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.entries()].map(([key, runs]) => {
    const n = runs.length;
    const c = runs.filter((r) => r.verdict === 'pass').length;
    return {
      key,
      clientId: runs[0]!.clientId,
      scenarioId: runs[0]!.scenarioId,
      trials: n,
      passes: c,
      verdict: worstVerdict(runs.map((r) => r.verdict)),
      passHatK: Array.from({ length: n }, (_, i) => passHatK(n, c, i + 1)),
      runIds: runs.map((r) => r.runId),
      ...judgeCell(runs),
      infraRetries: runs.reduce((a, r) => a + (r.infraRetries?.length ?? 0), 0),
    };
  });
}

/** Mean pass^k over pairs, for each k that every pair supports. */
export function overallPassHatK(stats: PairStats[]): Array<{ k: number; value: number }> {
  if (stats.length === 0) return [];
  const maxK = Math.min(...stats.map((s) => s.trials));
  return Array.from({ length: maxK }, (_, i) => ({ k: i + 1, value: stats.reduce((a, s) => a + s.passHatK[i]!, 0) / stats.length }));
}

export interface Matrix {
  clients: string[];
  scenarios: string[];
  cell: (scenarioId: string, clientId: string) => PairStats | undefined;
}

/** Rows are scenarios, columns are clients, both in first-seen order. */
export function buildMatrix(stats: PairStats[]): Matrix {
  const clients = [...new Set(stats.map((s) => s.clientId))];
  const scenarios = [...new Set(stats.map((s) => s.scenarioId))];
  const byKey = new Map(stats.map((s) => [s.key, s]));
  return { clients, scenarios, cell: (sc, cl) => byKey.get(`${cl}/${sc}`) };
}

const OUTCOME_LABEL: Record<CellOutcome, string> = {
  pass: 'pass',
  fail: 'FAIL',
  flaky: 'FLAKY',
  'known-failing': 'known-fail',
  'now-passing': 'NOW-PASSES',
  error: 'ERROR',
  inconclusive: 'INCONCLUSIVE',
  unsupported: 'UNSUPPORTED',
};

export function cellLabel(s: PairStats | undefined): string {
  if (!s) return '-';
  const v = OUTCOME_LABEL[s.outcome];
  return s.trials > 1 ? `${v} ${s.passes}/${s.trials}` : v;
}

/** Stable pass / stable fail / flaky counts, retries and knownFailing alerts, for summaries. */
export function stabilitySummary(stats: PairStats[]): string[] {
  const n = (o: (s: PairStats) => boolean) => stats.filter(o).length;
  const lines: string[] = [];
  if (stats.some((s) => s.trials > 1)) {
    lines.push(`cells: ${n((s) => s.stability === 'stable-pass')} stable pass, ${n((s) => s.stability === 'stable-fail')} stable fail, ${n((s) => s.stability === 'flaky')} flaky`);
  }
  const known = n((s) => s.outcome === 'known-failing');
  if (known) lines.push(`known failing (not failing the build): ${stats.filter((s) => s.outcome === 'known-failing').map((s) => `${s.key} (owner ${s.known!.owner}, until ${s.known!.expires})`).join(', ')}`);
  const retried = stats.reduce((a, s) => a + s.infraRetries, 0);
  if (retried) lines.push(`infra retries: ${retried} run${retried === 1 ? '' : 's'} rerun after an error or inconclusive result (failures are never retried)`);
  for (const s of stats) lines.push(...s.alerts.map((a) => `! ${a}`));
  return lines;
}

export function formatMatrix(stats: PairStats[]): string {
  const m = buildMatrix(stats);
  const first = Math.max(8, ...m.scenarios.map((s) => s.length)) + 2;
  const widths = m.clients.map((c) => Math.max(c.length, ...m.scenarios.map((s) => cellLabel(m.cell(s, c)).length)) + 2);
  const lines = [''.padEnd(first) + m.clients.map((c, i) => c.padEnd(widths[i]!)).join('')];
  for (const s of m.scenarios) lines.push(s.padEnd(first) + m.clients.map((c, i) => cellLabel(m.cell(s, c)).padEnd(widths[i]!)).join(''));
  const pk = overallPassHatK(stats);
  if (pk.length > 1) lines.push('', pk.map((p) => `pass^${p.k} ${p.value.toFixed(2)}`).join('   '));
  const extra = stabilitySummary(stats);
  if (extra.length) lines.push('', ...extra);
  return lines.map((l) => l.trimEnd()).join('\n');
}
