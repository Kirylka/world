// Flakiness as a first-class result.
//
// Over repeated trials a client x scenario cell is a stable pass, a stable fail or flaky (both
// passes and failures). Infrastructure errors and inconclusive runs are retried by the runner;
// failures never are, because retrying a failure until it passes hides exactly the flakiness a
// client will see in production. A cell listed in `knownFailing` (owner + expiry) doesn't fail
// the build while it keeps failing; once it passes, the build fails until the entry is removed,
// and an expired entry no longer counts.
import type { RunReport, Verdict } from './runner.ts';

export type Stability = 'stable-pass' | 'stable-fail' | 'flaky' | 'no-signal';

export type CellOutcome =
  | 'pass'
  | 'fail'
  | 'flaky'
  /** Fails (or is flaky), and a current knownFailing entry covers it. */
  | 'known-failing'
  /** A current knownFailing entry covers it, but every trial passed: remove the entry. */
  | 'now-passing'
  | 'error'
  | 'inconclusive'
  | 'unsupported';

/** What the runner attaches to each run of a cell covered by a knownFailing entry. */
export interface KnownFailingMark {
  owner: string;
  expires: string;
  reason: string;
  link?: string;
  expired: boolean;
}

export interface CellJudgement {
  stability: Stability;
  outcome: CellOutcome;
  known?: KnownFailingMark;
  alerts: string[];
}

/** Passes vs failures only: errors, inconclusive and unsupported runs say nothing about flakiness. */
export function stabilityOf(verdicts: Verdict[]): Stability {
  const pass = verdicts.filter((v) => v === 'pass').length;
  const fail = verdicts.filter((v) => v === 'fail').length;
  if (pass && fail) return 'flaky';
  if (fail) return 'stable-fail';
  if (pass && pass === verdicts.length) return 'stable-pass';
  return 'no-signal';
}

const NON_FAIL_ORDER: Verdict[] = ['error', 'inconclusive', 'unsupported'];

export function judgeCell(runs: Pick<RunReport, 'verdict' | 'clientId' | 'scenarioId' | 'knownFailing'>[]): CellJudgement {
  const verdicts = runs.map((r) => r.verdict);
  const stability = stabilityOf(verdicts);
  const known = runs[0]?.knownFailing;
  const cell = `${runs[0]?.clientId}/${runs[0]?.scenarioId}`;
  const alerts: string[] = [];
  const worstOther = NON_FAIL_ORDER.find((v) => verdicts.includes(v));
  const plain: CellOutcome = stability === 'flaky' ? 'flaky' : verdicts.includes('fail') ? 'fail' : (worstOther ?? 'pass');

  if (known && known.expired) {
    alerts.push(`${cell}: the knownFailing entry (owner ${known.owner}) expired on ${known.expires}; ${plain === 'pass' ? 'the cell passes, so remove the entry' : 'its failures count again'}`);
    return { stability, outcome: plain, known, alerts };
  }
  if (known) {
    if (stability === 'stable-pass') {
      alerts.push(`${cell} now passes: remove its knownFailing entry (owner ${known.owner}) so a regression is caught again`);
      return { stability, outcome: 'now-passing', known, alerts };
    }
    if (stability === 'stable-fail' || stability === 'flaky') {
      // Infrastructure trouble still counts: a known bug doesn't excuse a broken run.
      return { stability, outcome: worstOther ?? 'known-failing', known, alerts };
    }
  }
  return { stability, outcome: plain, ...(known ? { known } : {}), alerts };
}

export function groupCells<T extends Pick<RunReport, 'clientId' | 'scenarioId'>>(reports: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of reports) {
    const k = `${r.clientId}/${r.scenarioId}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return groups;
}

/** Exit code over cells: 1 failures (incl. flaky and now-passing known failures), 2 error, 3 inconclusive, 4 unsupported. */
export function exitCodeForCells(reports: Pick<RunReport, 'verdict' | 'clientId' | 'scenarioId' | 'knownFailing'>[]): number {
  if (reports.length === 0) return 2;
  const outcomes = new Set([...groupCells(reports).values()].map((runs) => judgeCell(runs).outcome));
  if (outcomes.has('fail') || outcomes.has('flaky') || outcomes.has('now-passing')) return 1;
  if (outcomes.has('error')) return 2;
  if (outcomes.has('inconclusive')) return 3;
  if (outcomes.has('unsupported')) return 4;
  return 0;
}

export function stabilityAlerts(reports: Pick<RunReport, 'verdict' | 'clientId' | 'scenarioId' | 'knownFailing'>[]): string[] {
  return [...groupCells(reports).values()].flatMap((runs) => judgeCell(runs).alerts);
}
