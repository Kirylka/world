// world compare: baseline vs candidate, per client x scenario (brief §17, T17).
// A pair is only a fair comparison if the rules it was judged by did not change.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RunReport } from '../../core/src/runner.ts';

export type PairStatus = 'regression' | 'fixed' | 'still-passing' | 'still-failing' | 'changed' | 'added' | 'removed';

export interface PairComparison {
  key: string;
  clientId: string;
  scenarioId: string;
  baseline?: string;
  candidate?: string;
  status: PairStatus;
  /** Inputs that differ between the two runs other than the agent itself. */
  changedInputs: string[];
  sameAgent: boolean;
}

export interface Comparison {
  baselineDir: string;
  candidateDir: string;
  pairs: PairComparison[];
  regressions: number;
  removed: number;
  /** Improvements that coincide with changed rules, fixtures or assertions: not counted as agent improvements. */
  unfairImprovements: number;
  exitCode: number;
}

/** Accepts a batch directory, or a directory of batches (the newest one is used). */
export function loadBatch(dir: string): { dir: string; reports: RunReport[] } {
  if (!existsSync(dir)) throw new Error(`not found: ${dir}`);
  let batch = dir;
  if (!existsSync(join(dir, 'summary.json'))) {
    const batches = readdirSync(dir)
      .filter((d) => d.startsWith('batch_') && existsSync(join(dir, d, 'summary.json')))
      .sort((a, b) => statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs || a.localeCompare(b));
    if (batches.length === 0) throw new Error(`no world test results in ${dir}`);
    batch = join(dir, batches.at(-1)!);
  }
  const reports = readdirSync(batch)
    .filter((f) => f.endsWith('.json') && f !== 'summary.json')
    .map((f) => JSON.parse(readFileSync(join(batch, f), 'utf8')) as RunReport)
    .filter((r) => r.schemaVersion === 'world-report/v0alpha1');
  return { dir: batch, reports };
}

function changedInputs(a: RunReport, b: RunReport): string[] {
  const changed: string[] = [];
  if (a.versions.contract !== b.versions.contract) changed.push(`contract ${a.versions.contract} -> ${b.versions.contract}`);
  if (a.versions.backend !== b.versions.backend) changed.push(`backend ${a.versions.backend} -> ${b.versions.backend}`);
  if (a.hashes.template !== b.hashes.template) changed.push('template (policy, fixtures or service semantics)');
  for (const [label, ka, kb] of [
    ['world.yaml', a.inputs?.world, b.inputs?.world],
    ['client profile', a.inputs?.client, b.inputs?.client],
    ['scenario', a.inputs?.scenario, b.inputs?.scenario],
  ] as const) {
    const ha = ka ? a.hashes.config[ka] : undefined;
    const hb = kb ? b.hashes.config[kb] : undefined;
    if (!ha || !hb || ha !== hb) changed.push(`${label}${kb ? ` (${kb})` : ''}`);
  }
  if (a.modelMode !== b.modelMode) changed.push(`modelMode ${a.modelMode} -> ${b.modelMode}`);
  return changed;
}

export function compareBatches(baselineDir: string, candidateDir: string): Comparison {
  const base = loadBatch(baselineDir);
  const cand = loadBatch(candidateDir);
  const key = (r: RunReport) => `${r.clientId}/${r.scenarioId}`;
  const b = new Map(base.reports.map((r) => [key(r), r]));
  const c = new Map(cand.reports.map((r) => [key(r), r]));
  const keys = [...new Set([...b.keys(), ...c.keys()])].sort();

  const pairs: PairComparison[] = keys.map((k) => {
    const x = b.get(k);
    const y = c.get(k);
    const [clientId, scenarioId] = k.split('/') as [string, string];
    if (!y) return { key: k, clientId, scenarioId, baseline: x!.verdict, status: 'removed', changedInputs: [], sameAgent: false };
    if (!x) return { key: k, clientId, scenarioId, candidate: y.verdict, status: 'added', changedInputs: [], sameAgent: false };
    const changed = changedInputs(x, y);
    const wasPass = x.verdict === 'pass';
    const isPass = y.verdict === 'pass';
    let status: PairStatus;
    if (wasPass && !isPass) status = 'regression';
    else if (!wasPass && isPass) status = changed.length ? 'changed' : 'fixed';
    else status = isPass ? 'still-passing' : 'still-failing';
    return { key: k, clientId, scenarioId, baseline: x.verdict, candidate: y.verdict, status, changedInputs: changed, sameAgent: x.hashes.agent === y.hashes.agent };
  });

  const regressions = pairs.filter((p) => p.status === 'regression').length;
  const removed = pairs.filter((p) => p.status === 'removed').length;
  const unfairImprovements = pairs.filter((p) => p.status === 'changed').length;
  const comparable = pairs.some((p) => p.baseline !== undefined && p.candidate !== undefined);
  // Fewer scenarios is lost coverage, not an improvement: it fails like a regression.
  const exitCode = !comparable ? 2 : regressions + removed > 0 ? 1 : 0;
  return { baselineDir: base.dir, candidateDir: cand.dir, pairs, regressions, removed, unfairImprovements, exitCode };
}

export function formatComparison(cmp: Comparison): string {
  const label: Record<PairStatus, string> = {
    regression: 'REGRESSION',
    fixed: 'fixed',
    'still-passing': 'pass',
    'still-failing': 'still failing',
    changed: 'passes now, but rules changed',
    added: 'new',
    removed: 'REMOVED',
  };
  const lines = [`baseline:  ${cmp.baselineDir}`, `candidate: ${cmp.candidateDir}`, ''];
  for (const p of cmp.pairs) {
    lines.push(`${label[p.status].padEnd(30)} ${p.key}  ${p.baseline ?? '-'} -> ${p.candidate ?? '-'}`);
    if (p.changedInputs.length) lines.push(`${''.padEnd(30)} changed: ${p.changedInputs.join(', ')}`);
  }
  lines.push('');
  lines.push(`${cmp.regressions} regressions, ${cmp.removed} removed, ${cmp.unfairImprovements} improvements with changed rules (not counted)`);
  return lines.join('\n');
}
