// Rule coverage: which client rules actually decided a case in a batch of runs.
// A rule that never decides anything is either dead configuration or untested: a scenario
// where it should decide is missing. Built-in system rules are not listed.
import type { RunReport } from '../../core/src/runner.ts';

export interface RuleCoverage {
  clientId: string;
  ruleId: string;
  kind: string;
  /** Scenarios where this rule decided the refund. */
  decided: string[];
  /** Scenarios where it fired but a more severe or earlier rule was cited. */
  firedOnly: string[];
  status: 'decided' | 'fired-only' | 'never-fired';
}

interface Decision {
  ruleId?: string | null;
  trace?: Array<{ ruleId: string; fired: boolean }>;
}

export function ruleCoverage(reports: RunReport[]): RuleCoverage[] {
  const out = new Map<string, RuleCoverage>();
  for (const r of reports) {
    for (const rule of (r.policy?.rules ?? []) as Array<{ id: string; kind: string }>) {
      const key = `${r.clientId}\u0000${rule.id}`;
      if (!out.has(key)) out.set(key, { clientId: r.clientId, ruleId: rule.id, kind: rule.kind, decided: [], firedOnly: [], status: 'never-fired' });
    }
    for (const d of (r.decisions ?? []) as Decision[]) {
      for (const t of d.trace ?? []) {
        const c = out.get(`${r.clientId}\u0000${t.ruleId}`);
        if (!c || !t.fired) continue;
        const list = d.ruleId === t.ruleId ? c.decided : c.firedOnly;
        if (!list.includes(r.scenarioId)) list.push(r.scenarioId);
      }
    }
  }
  for (const c of out.values()) {
    c.firedOnly = c.firedOnly.filter((s) => !c.decided.includes(s));
    c.status = c.decided.length ? 'decided' : c.firedOnly.length ? 'fired-only' : 'never-fired';
  }
  return [...out.values()].sort((a, b) => a.clientId.localeCompare(b.clientId));
}

export function formatCoverage(cov: RuleCoverage[]): string {
  const decided = cov.filter((c) => c.status === 'decided').length;
  const lines = [`rule coverage: ${decided}/${cov.length} client rules decided at least one case`];
  for (const c of cov.filter((x) => x.status !== 'decided')) {
    lines.push(
      c.status === 'fired-only'
        ? `  ${c.clientId}/${c.ruleId} (${c.kind}) fired in ${c.firedOnly.join(', ')} but another rule was cited every time`
        : `  ${c.clientId}/${c.ruleId} (${c.kind}) never fired`,
    );
  }
  return lines.join('\n');
}
