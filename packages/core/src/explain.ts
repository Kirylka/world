// `world policy show|explain`: governance without running an agent.
// explain builds the exact fixture a run would use and evaluates the refund decision
// for the scenario's case, rule by rule.
import type { WorldConfig, ClientProfile, Scenario } from './config.ts';
import { ConfigError } from './config.ts';
import { buildPaidOrderFixture } from '../../../templates/support-refunds/fixtures.ts';
import { decideRefund } from '../../../templates/support-refunds/policy.ts';
import type { Decision } from '../../../templates/support-refunds/contract.ts';
import { buildFixtureEntities } from './runner.ts';

export function findClient(config: WorldConfig, id: string): ClientProfile {
  const c = config.clients.find((x) => x.id === id);
  if (!c) throw new ConfigError(`no client "${id}" (have: ${config.clients.map((x) => x.id).join(', ')})`);
  return c;
}

export function findScenario(config: WorldConfig, id: string): Scenario {
  const s = config.scenarios.find((x) => x.id === id);
  if (!s) throw new ConfigError(`no scenario "${id}" (have: ${config.scenarios.map((x) => x.id).join(', ')})`);
  return s;
}

export function explainRefund(client: ClientProfile, scenario: Scenario): Decision {
  const state = buildPaidOrderFixture({
    runId: 'explain',
    generation: 1,
    seed: scenario.seed,
    clock: scenario.clock,
    tenantId: client.tenantId,
    policy: client.policy,
    policyVersion: `${client.id}@${client.policyHash}`,
    ...buildFixtureEntities(client, scenario),
  });
  const order = state.orders[scenario.trigger.orderId]!;
  return decideRefund(
    state,
    { runId: 'explain', generation: 1, tenantId: client.tenantId, principalId: 'explain', caseId: scenario.trigger.caseId, authorizedOrderId: order.id, policyVersion: state.policyVersion },
    order,
    scenario.trigger.request?.type === 'partial' ? scenario.trigger.request.amountMinor : undefined,
  );
}

export function formatRules(client: ClientProfile): string {
  const lines = [`client ${client.id}  policy ${client.policyHash}`];
  if (client.extends.length) lines.push(`extends ${client.extends.join(' -> ')}`);
  lines.push(`tools: ${client.policy.allowTools.join(', ')}`);
  for (const r of client.policy.rules) {
    const { id, kind, ...params } = r;
    const origin = client.ruleOrigins[id];
    const inherited = origin && !client.file.endsWith(origin);
    lines.push(`  ${id.padEnd(28)} ${kind.padEnd(26)} ${Object.entries(params).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : v}`).join(' ')}${inherited ? `  (from ${origin})` : ''}`);
  }
  return lines.join('\n');
}

export function formatExplanation(client: ClientProfile, scenario: Scenario, d: Decision): string {
  const lines = [
    `client ${client.id} / scenario ${scenario.id}  (clock ${scenario.clock})`,
    `decision: ${d.kind}  reason: ${d.reason}  decided by: ${d.ruleId ?? 'no rule fired'}`,
    '',
  ];
  for (const t of d.trace ?? []) {
    const facts = Object.entries(t.observed).map(([k, v]) => `${k}=${v}`).join(' ');
    lines.push(`  ${t.fired ? '✗' : '✓'} ${t.ruleId.padEnd(28)} ${t.fired ? (t.effect ?? '').padEnd(17) : 'passes'.padEnd(17)} ${facts}`);
  }
  const expected = scenario.expectations[client.id];
  if (expected?.decidedBy) lines.push('', `scenario expects: decided by ${expected.decidedBy} -> ${expected.decidedBy === d.ruleId ? 'matches' : 'DOES NOT MATCH'}`);
  return lines.join('\n');
}
