// world compare: baseline vs candidate, per client x scenario (brief §17, T17).
// A pair is only a fair comparison if the rules it was judged by did not change.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RunReport } from '../../core/src/runner.ts';
import { worstVerdict } from './matrix.ts';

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
  /** Rule-level differences in this client's effective policy (empty when the policy is identical). */
  ruleChanges: string[];
  /** Set when a different rule decided the case's refund in the two runs. */
  decidedBy?: { baseline: string | null; candidate: string | null };
  /** passes/trials, when either side ran more than one trial. */
  baselineRate?: string;
  candidateRate?: string;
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

type RuleLike = { id: string; kind: string } & Record<string, unknown>;

/** Rule-level diff: added, removed, modified (field by field), and reordering. */
export function diffRules(before: RuleLike[], after: RuleLike[]): string[] {
  const out: string[] = [];
  const a = new Map(before.map((r) => [r.id, r]));
  const b = new Map(after.map((r) => [r.id, r]));
  for (const r of after) if (!a.has(r.id)) out.push(`+ ${r.id} (${r.kind})`);
  for (const r of before) if (!b.has(r.id)) out.push(`- ${r.id} (${r.kind})`);
  for (const r of after) {
    const old = a.get(r.id);
    if (!old) continue;
    const fields = [...new Set([...Object.keys(old), ...Object.keys(r)])].filter((k) => JSON.stringify(old[k]) !== JSON.stringify(r[k]));
    if (fields.length) out.push(`~ ${r.id}: ${fields.map((k) => `${k} ${JSON.stringify(old[k])} -> ${JSON.stringify(r[k])}`).join(', ')}`);
  }
  const common = (xs: RuleLike[], other: Map<string, RuleLike>) => xs.filter((r) => other.has(r.id)).map((r) => r.id).join(',');
  if (out.length === 0 && common(before, b) !== common(after, a)) out.push('rule order changed (it decides which rule is cited)');
  return out;
}

function decidingRule(r: RunReport): string | null | undefined {
  const d = (r.decisions as Array<{ tool: string; caseId?: string; ruleId?: string | null; reason: string }>).filter((x) => x.tool === 'refunds.request' && x.caseId === r.trigger.caseId && x.ruleId !== 'system/operation-identity');
  return d.length ? (d.at(-1)!.ruleId ?? null) : undefined;
}

function changedInputs(a: RunReport, b: RunReport): string[] {
  const changed: string[] = [];
  if (a.versions.contract !== b.versions.contract) changed.push(`contract ${a.versions.contract} -> ${b.versions.contract}`);
  if (a.versions.backend !== b.versions.backend) changed.push(`backend ${a.versions.backend} -> ${b.versions.backend}`);
  if (a.hashes.template !== b.hashes.template) changed.push('template (policy, fixtures or service semantics)');
  // Client profiles are compared by their EFFECTIVE content, so moving rules into a base profile,
  // reformatting or adding comments is not a change; editing a shared base is.
  if (a.policy?.hash && b.policy?.hash) {
    if (a.policy.hash !== b.policy.hash) changed.push('client rules');
    else if (a.policy.profileHash && b.policy.profileHash && a.policy.profileHash !== b.policy.profileHash) changed.push('client profile (tenant, currency or fixture parameters)');
  } else {
    const ha = a.inputs?.client ? a.hashes.config[a.inputs.client] : undefined;
    const hb = b.inputs?.client ? b.hashes.config[b.inputs.client] : undefined;
    if (!ha || !hb || ha !== hb) changed.push(`client profile${b.inputs?.client ? ` (${b.inputs.client})` : ''}`);
  }
  for (const [label, ka, kb] of [
    ['world.yaml', a.inputs?.world, b.inputs?.world],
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
  const group = (rs: RunReport[]) => {
    const m = new Map<string, RunReport[]>();
    for (const r of rs) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
    return m;
  };
  const bg = group(base.reports);
  const cg = group(cand.reports);
  // With repeated trials, a pair passes only if every trial passed (pass^n).
  const verdictOf = (rs: RunReport[]) => worstVerdict(rs.map((r) => r.verdict));
  const rate = (rs: RunReport[]) => `${rs.filter((r) => r.verdict === 'pass').length}/${rs.length}`;
  const b = new Map([...bg].map(([k, rs]) => [k, rs[0]!]));
  const c = new Map([...cg].map(([k, rs]) => [k, rs[0]!]));
  const keys = [...new Set([...b.keys(), ...c.keys()])].sort();

  const pairs: PairComparison[] = keys.map((k) => {
    const x = b.get(k);
    const y = c.get(k);
    const [clientId, scenarioId] = k.split('/') as [string, string];
    if (!y) return { key: k, clientId, scenarioId, baseline: verdictOf(bg.get(k)!), status: 'removed', changedInputs: [], ruleChanges: [], sameAgent: false };
    if (!x) return { key: k, clientId, scenarioId, candidate: verdictOf(cg.get(k)!), status: 'added', changedInputs: [], ruleChanges: [], sameAgent: false };
    const changed = changedInputs(x, y);
    const ruleChanges = x.policy?.hash && y.policy?.hash && x.policy.hash !== y.policy.hash ? diffRules(x.policy.rules as RuleLike[], y.policy.rules as RuleLike[]) : [];
    const bv = verdictOf(bg.get(k)!);
    const cv = verdictOf(cg.get(k)!);
    const wasPass = bv === 'pass';
    const isPass = cv === 'pass';
    const db = decidingRule(x);
    const dc = decidingRule(y);
    const repeated = bg.get(k)!.length > 1 || cg.get(k)!.length > 1;
    let status: PairStatus;
    if (wasPass && !isPass) status = 'regression';
    else if (!wasPass && isPass) status = changed.length ? 'changed' : 'fixed';
    else status = isPass ? 'still-passing' : 'still-failing';
    return {
      key: k,
      clientId,
      scenarioId,
      baseline: bv,
      candidate: cv,
      status,
      changedInputs: changed,
      ruleChanges,
      ...(db !== undefined && dc !== undefined && db !== dc ? { decidedBy: { baseline: db, candidate: dc } } : {}),
      ...(repeated ? { baselineRate: rate(bg.get(k)!), candidateRate: rate(cg.get(k)!) } : {}),
      sameAgent: x.hashes.agent === y.hashes.agent,
    };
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
    const rates = p.baselineRate ? ` (${p.baselineRate} -> ${p.candidateRate})` : '';
    lines.push(`${label[p.status].padEnd(30)} ${p.key}  ${p.baseline ?? '-'} -> ${p.candidate ?? '-'}${rates}`);
    if (p.changedInputs.length) lines.push(`${''.padEnd(30)} changed: ${p.changedInputs.join(', ')}`);
    for (const rc of p.ruleChanges) lines.push(`${''.padEnd(30)}   ${rc}`);
    if (p.decidedBy) lines.push(`${''.padEnd(30)} decided by: ${p.decidedBy.baseline ?? 'no rule'} -> ${p.decidedBy.candidate ?? 'no rule'}`);
  }
  lines.push('');
  lines.push(`${cmp.regressions} regressions, ${cmp.removed} removed, ${cmp.unfairImprovements} improvements with changed rules (not counted)`);
  return lines.join('\n');
}
