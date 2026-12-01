// Agency view: clients x scenarios, and pass^k over repeated trials (idea from τ²-bench).
//
// pass^k is the chance that ALL of k independent trials of a pair pass. From n trials with
// c passes, the unbiased estimate is C(c, k) / C(n, k). pass^1 is the plain pass rate; a
// flaky agent drops quickly as k grows, which is what a client cares about in production.
import type { RunReport, Verdict } from '../../core/src/runner.ts';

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

export function cellLabel(s: PairStats | undefined): string {
  if (!s) return '-';
  const v = s.verdict === 'pass' ? 'pass' : s.verdict.toUpperCase();
  return s.trials > 1 ? `${v} ${s.passes}/${s.trials}` : v;
}

export function formatMatrix(stats: PairStats[]): string {
  const m = buildMatrix(stats);
  const first = Math.max(8, ...m.scenarios.map((s) => s.length)) + 2;
  const widths = m.clients.map((c) => Math.max(c.length, ...m.scenarios.map((s) => cellLabel(m.cell(s, c)).length)) + 2);
  const lines = [''.padEnd(first) + m.clients.map((c, i) => c.padEnd(widths[i]!)).join('')];
  for (const s of m.scenarios) lines.push(s.padEnd(first) + m.clients.map((c, i) => cellLabel(m.cell(s, c)).padEnd(widths[i]!)).join(''));
  const pk = overallPassHatK(stats);
  if (pk.length > 1) lines.push('', pk.map((p) => `pass^${p.k} ${p.value.toFixed(2)}`).join('   '));
  return lines.map((l) => l.trimEnd()).join('\n');
}
