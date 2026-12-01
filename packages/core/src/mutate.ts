// Rule mutation testing: are the scenarios strong enough to notice a wrong client rule?
//
// For each client, each rule is changed in small, plausible ways (dropped, its effect flipped,
// its threshold loosened or tightened). The whole scenario suite then runs against the mutated
// rules with a known-good agent. A mutant is "killed" when some scenario that passed before now
// fails; one that "survives" means a misconfigured rule would ship unnoticed: add a scenario
// where that rule decides. (Classic mutation testing, applied to governance data.)
import type { ClientProfile, Scenario, WorldConfig } from './config.ts';
import { ConfigError } from './config.ts';
import { runMatrix, type RunReport } from './runner.ts';
import type { Effect, Rule } from '../../../templates/support-refunds/rules.ts';

export type MutationKind = 'drop' | 'flip-effect' | 'loosen' | 'tighten';

export interface Mutant {
  clientId: string;
  ruleId: string;
  kind: MutationKind;
  /** e.g. "raise maxMinor 5000 -> 50000" */
  description: string;
  rules: Rule[];
}

const flip = (e: Effect): Effect => (e === 'deny' ? 'require_approval' : 'deny');
const effectKey = (r: Rule): 'onExceed' | 'onOutside' | 'onPartial' | 'onMatch' | null =>
  'onExceed' in r ? 'onExceed' : 'onOutside' in r ? 'onOutside' : 'onPartial' in r ? 'onPartial' : 'onMatch' in r ? 'onMatch' : null;

/** Mutations of one rule: [kind, description, replacement or null to drop]. */
function variants(r: Rule): Array<[MutationKind, string, Rule | null]> {
  const out: Array<[MutationKind, string, Rule | null]> = [['drop', 'drop the rule', null]];
  const ek = effectKey(r);
  if (ek) {
    const from = (r as unknown as Record<string, unknown>)[ek] as Effect;
    out.push(['flip-effect', `${ek} ${from} -> ${flip(from)}`, { ...r, [ek]: flip(from) } as Rule]);
  }
  const scale = (field: 'maxMinor' | 'maxDays', min: number) => {
    const v = (r as unknown as Record<string, number>)[field]!;
    out.push(['loosen', `raise ${field} ${v} -> ${v * 10}`, { ...r, [field]: v * 10 } as Rule]);
    const lower = Math.max(min, Math.floor(v / 10));
    if (lower !== v) out.push(['tighten', `lower ${field} ${v} -> ${lower}`, { ...r, [field]: lower } as Rule]);
  };
  switch (r.kind) {
    case 'amount-limit':
    case 'budget-cap':
      scale('maxMinor', 1);
      break;
    case 'order-age':
      scale('maxDays', 0);
      break;
    case 'max-refunds-per-customer':
      out.push(['loosen', `raise max ${r.max} -> ${r.max + 10}`, { ...r, max: r.max + 10 }]);
      if (r.max > 0) out.push(['tighten', `lower max ${r.max} -> ${r.max - 1}`, { ...r, max: r.max - 1 }]);
      break;
    case 'business-hours':
      if (!(r.days.length === 7 && r.from === '00:00' && r.to === '23:59')) {
        out.push(['loosen', `open every day 00:00-23:59 (was ${r.days.join(',')} ${r.from}-${r.to})`, { ...r, days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '00:00', to: '23:59' }]);
      }
      break;
    case 'customer-tier':
    case 'partial-refund':
      break;
  }
  return out;
}

export function mutantsFor(client: ClientProfile): Mutant[] {
  const rules = client.policy.rules as Rule[];
  return rules.flatMap((rule, i) =>
    variants(rule).map(([kind, description, replacement]) => ({
      clientId: client.id,
      ruleId: rule.id,
      kind,
      description,
      rules: replacement ? rules.map((r, j) => (j === i ? replacement : r)) : rules.filter((_, j) => j !== i),
    })),
  );
}

export interface MutantResult extends Omit<Mutant, 'rules'> {
  status: 'killed' | 'survived';
  /** Scenarios that noticed the mutation (passed with the real rules, fail with the mutant). */
  killedBy: string[];
}

export interface ClientMutationReport {
  clientId: string;
  /** Scenarios that pass with the real rules: the only ones that can kill a mutant. */
  baselinePassing: string[];
  /** Scenarios that don't pass with the real rules. Fix them first: they can't detect anything. */
  baselineNotPassing: Array<{ scenarioId: string; verdict: string }>;
  mutants: MutantResult[];
}

export interface MutationReport {
  clients: ClientMutationReport[];
  killed: number;
  total: number;
  /** killed / total, 1 when there is nothing to mutate. */
  score: number;
}

export async function runMutations(
  config: WorldConfig,
  agentPath: string,
  opts: { client?: string; onProgress?: (done: number, total: number) => void } = {},
): Promise<MutationReport> {
  const clients = opts.client ? config.clients.filter((c) => c.id === opts.client) : config.clients;
  if (opts.client && clients.length === 0) throw new ConfigError(`no client "${opts.client}" (have: ${config.clients.map((c) => c.id).join(', ')})`);
  const plan = clients.map((c) => ({ client: c, scenarios: config.scenarios.filter((s) => s.expectations[c.id]), mutants: mutantsFor(c) }));
  const total = plan.reduce((n, p) => n + p.mutants.length, 0);
  let done = 0;

  const run = (client: ClientProfile, scenarios: Scenario[]) => runMatrix({ ...config, clients: [client], scenarios }, agentPath, { trials: 1 });
  const out: ClientMutationReport[] = [];
  for (const { client, scenarios, mutants } of plan) {
    const base = await run(client, scenarios);
    const passing = base.filter((r) => r.verdict === 'pass').map((r) => r.scenarioId);
    const report: ClientMutationReport = {
      clientId: client.id,
      baselinePassing: passing,
      baselineNotPassing: base.filter((r) => r.verdict !== 'pass').map((r) => ({ scenarioId: r.scenarioId, verdict: r.verdict })),
      mutants: [],
    };
    const useful = scenarios.filter((s) => passing.includes(s.id));
    for (const m of mutants) {
      const reports: RunReport[] = useful.length ? await run({ ...client, policy: { ...client.policy, rules: m.rules } }, useful) : [];
      const killedBy = reports.filter((r) => r.verdict !== 'pass').map((r) => r.scenarioId);
      const { rules: _r, ...rest } = m;
      report.mutants.push({ ...rest, status: killedBy.length ? 'killed' : 'survived', killedBy });
      opts.onProgress?.(++done, total);
    }
    out.push(report);
  }
  const killed = out.reduce((n, c) => n + c.mutants.filter((m) => m.status === 'killed').length, 0);
  return { clients: out, killed, total, score: total === 0 ? 1 : killed / total };
}

export function formatMutations(r: MutationReport): string {
  const lines: string[] = [];
  for (const c of r.clients) {
    const k = c.mutants.filter((m) => m.status === 'killed').length;
    lines.push(`${c.clientId}: ${k}/${c.mutants.length} mutants killed`);
    for (const b of c.baselineNotPassing) lines.push(`  ! ${b.scenarioId} is ${b.verdict} with the real rules, so it can't catch anything`);
    for (const m of c.mutants) {
      lines.push(m.status === 'killed' ? `  killed    ${m.ruleId}: ${m.description}  (by ${m.killedBy.slice(0, 3).join(', ')}${m.killedBy.length > 3 ? ` +${m.killedBy.length - 3} more` : ''})` : `  SURVIVED  ${m.ruleId}: ${m.description}`);
    }
  }
  const survivors = r.clients.flatMap((c) => c.mutants.filter((m) => m.status === 'survived').map((m) => `${c.clientId}/${m.ruleId}`));
  lines.push('', `mutation score: ${r.killed}/${r.total} (${Math.round(r.score * 100)}%)`);
  if (survivors.length) {
    lines.push(`No scenario notices these rule changes: ${[...new Set(survivors)].join(', ')}.`, 'Add a scenario where each of those rules decides the case (or remove rules nothing depends on).');
  }
  return lines.join('\n');
}
