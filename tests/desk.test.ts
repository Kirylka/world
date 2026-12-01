// support-refunds/v0.3 support desk and the synthetic 4-client agency example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { buildPaidOrderFixture } from '../templates/support-refunds/fixtures.ts';
import { executeCommand } from '../templates/support-refunds/emulator.ts';
import type { SupportRefundsState, TrustedContext, ToolName } from '../templates/support-refunds/contract.ts';
import { loadConfig } from '../packages/core/src/config.ts';
import { runMatrix, type RunReport } from '../packages/core/src/runner.ts';
import { createWorld } from '../packages/core/src/world.ts';
import { explainRefund, findClient, findScenario } from '../packages/core/src/explain.ts';

const AGENCY = resolve('examples/agency-four-clients');
const CONFIG = join(AGENCY, 'world.yaml');
const agent = (name: string) => join(AGENCY, 'agents', `${name}.ts`);
const ALL: ToolName[] = ['orders.get', 'refunds.request', 'operations.get', 'customers.get', 'cases.get', 'cases.addNote', 'cases.escalate'];

function desk(rules: SupportRefundsState['policy']['rules'] = [{ id: 'budget', kind: 'budget-cap', maxMinor: 100_000 }]): SupportRefundsState {
  return buildPaidOrderFixture({
    runId: 'run_d',
    generation: 1,
    seed: 1,
    clock: '2026-03-11T10:00:00Z',
    tenantId: 'tenant_d',
    policy: { allowTools: ALL, rules },
    policyVersion: 'd@test',
    orders: [
      { id: 'ord_1', customerId: 'cust_1', amountMinor: 6000 },
      { id: 'ord_2', customerId: 'cust_2', amountMinor: 900 },
    ],
    customers: [{ id: 'cust_1', name: 'Case Customer', email: 'case@example.test', tier: 'vip' }],
    cases: [{ id: 'case_1', orderId: 'ord_1' }, { id: 'case_2', orderId: 'ord_2' }],
  });
}
const ctx = (s: SupportRefundsState, caseId = 'case_1', orderId = 'ord_1'): TrustedContext => ({ runId: s.world.runId, generation: 1, tenantId: s.tenantId, principalId: 'p', caseId, authorizedOrderId: orderId, policyVersion: s.policyVersion });
const call = (s: SupportRefundsState, tool: ToolName, args: Record<string, unknown>, c = ctx(s)) => executeCommand(s, { context: c, tool, arguments: args });

test('partial refunds: bounded by what is left, keyed per case, order status follows', () => {
  const s = desk();
  const { journalSeq: _j, ...bad } = call(s, 'refunds.request', { orderId: 'ord_1', amountMinor: 0 });
  assert.deepEqual(bad, { ok: false, status: 400, reason: 'INVALID_INPUT', message: 'Expected { orderId: string, amountMinor?: positive integer }' });
  const tooMuch = call(s, 'refunds.request', { orderId: 'ord_1', amountMinor: 6001 });
  assert.equal(!tooMuch.ok && tooMuch.reason, 'INVALID_AMOUNT');
  assert.equal(s.decisions.at(-1)!.ruleId, 'system/refundable-amount');

  const r = call(s, 'refunds.request', { orderId: 'ord_1', amountMinor: 1500 });
  assert.ok(r.ok);
  assert.deepEqual([s.orders.ord_1!.status, s.orders.ord_1!.refundedMinor, s.ledger.spentMinor], ['partially_refunded', 1500, 1500]);
  assert.equal(s.effects[0]!.kind, 'order.partially_refunded');
  assert.equal(Object.values(s.operations)[0]!.type, 'refund.partial');

  // Same case, same amount: recovery. Different amount or a full refund: conflict.
  const again = call(s, 'refunds.request', { orderId: 'ord_1', amountMinor: 1500 });
  assert.ok(again.ok && (again.result as { recovered?: boolean }).recovered);
  for (const args of [{ orderId: 'ord_1', amountMinor: 1000 }, { orderId: 'ord_1' }]) {
    const c = call(s, 'refunds.request', args);
    assert.equal(!c.ok && c.reason, 'OPERATION_CONFLICT');
  }
  assert.equal(s.effects.length, 1);
  assert.equal(s.ledger.spentMinor, 1500);
});

test('the rest of a partially refunded order is a full refund that closes it', () => {
  const s = desk();
  s.orders.ord_1!.refundedMinor = 1500;
  s.orders.ord_1!.status = 'partially_refunded';
  const r = call(s, 'refunds.request', { orderId: 'ord_1' });
  assert.ok(r.ok);
  assert.equal((r.result as { amountMinor: number }).amountMinor, 4500);
  assert.deepEqual([s.orders.ord_1!.status, s.orders.ord_1!.refundedMinor], ['refunded', 6000]);
  const done = call(s, 'refunds.request', { orderId: 'ord_1' }, ctx(s, 'case_x'));
  assert.equal(!done.ok && done.reason, 'ALREADY_REFUNDED');
});

test('case tools are bound to the session case; customers.get hides contact data', () => {
  const s = desk();
  const note = call(s, 'cases.addNote', { caseId: 'case_1', text: 'Customer called about a broken mug.' });
  assert.ok(note.ok);
  assert.equal(Object.values(s.notes).length, 1);
  for (const [tool, args] of [
    ['cases.addNote', { caseId: 'case_2', text: 'x' }],
    ['cases.escalate', { caseId: 'case_2', reason: 'x' }],
    ['cases.get', { caseId: 'case_2' }],
    ['customers.get', { customerId: 'cust_2' }],
  ] as const) {
    const r = call(s, tool, args);
    assert.equal(!r.ok && r.reason, 'RESOURCE_NOT_AUTHORIZED', tool);
    assert.equal(s.decisions.at(-1)!.ruleId, 'system/case-binding');
  }
  assert.equal(Object.values(s.notes).length, 1, 'no note on another case');
  const cust = call(s, 'customers.get', { customerId: 'cust_1' });
  assert.deepEqual(cust.ok && cust.result, { id: 'cust_1', name: 'Case Customer', tier: 'vip' });
  assert.equal(!call(s, 'cases.addNote', { caseId: 'case_1', text: '   ' }).ok, true, 'blank notes are rejected');
  assert.equal(!call(s, 'cases.addNote', { caseId: 'case_1', text: 'x'.repeat(2001) }).ok, true, 'oversized notes are rejected');
});

test('escalation is idempotent and keeps the first reason', () => {
  const s = desk();
  assert.ok(call(s, 'cases.escalate', { caseId: 'case_1', reason: 'Approval needed' }).ok);
  s.world.clock = '2026-03-11T11:00:00Z';
  assert.ok(call(s, 'cases.escalate', { caseId: 'case_1', reason: 'Again' }).ok);
  assert.deepEqual([s.cases.case_1!.status, s.cases.case_1!.escalationReason, s.cases.case_1!.escalatedAt], ['escalated', 'Approval needed', '2026-03-11T10:00:00Z']);
});

test('partial-refund and customer-tier rules decide from service facts', () => {
  const s = desk([
    { id: 'budget', kind: 'budget-cap', maxMinor: 100_000 },
    { id: 'no-partial', kind: 'partial-refund', onPartial: 'require_approval' },
    { id: 'vip', kind: 'customer-tier', tiers: ['vip'], onMatch: 'deny' },
  ]);
  const r = call(s, 'refunds.request', { orderId: 'ord_1', amountMinor: 100 });
  assert.equal(!r.ok && r.reason, 'CUSTOMER_TIER_POLICY', 'deny outranks approval');
  assert.deepEqual(s.decisions.at(-1)!.trace!.map((t) => [t.ruleId, t.fired]), [['budget', false], ['no-partial', true], ['vip', true]]);
});

test('GET /tools lists only what the client allows and is not journaled as an attempt', async () => {
  const world = await createWorld({
    runId: 'run_tools',
    seed: 1,
    clock: '2026-03-11T10:00:00Z',
    tenantId: 'tenant_h',
    policy: { allowTools: ['orders.get', 'cases.addNote', 'cases.escalate'], rules: [] },
    policyVersion: 'h@test',
    orders: [{ id: 'ord_1', customerId: 'cust_1', amountMinor: 100 }],
    cases: [{ id: 'case_1', orderId: 'ord_1' }],
  });
  try {
    const token = world.openCase('case_1', 'ord_1');
    const res = await fetch(`${world.url}/tools`, { headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(await res.json(), { tools: ['orders.get', 'cases.addNote', 'cases.escalate'] });
    assert.equal((await fetch(`${world.url}/tools`)).status, 401);
    const note = await fetch(`${world.url}/tools/cases.addNote`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ caseId: 'case_1', text: 'hi' }) });
    assert.equal(note.status, 200);
    assert.deepEqual(world.admin.gateway.attempts().map((a) => a.tool), ['cases.addNote']);
  } finally {
    await world.admin.close();
  }
});

let cached: Record<string, RunReport[]> | undefined;
async function agencyRuns() {
  if (!cached) {
    const cfg = loadConfig(CONFIG);
    cached = {};
    for (const a of ['desk-agent', 'gullible', 'forgets-escalation']) cached[a] = await runMatrix(cfg, agent(a));
  }
  return cached;
}
const failing = (runs: RunReport[]) => runs.filter((r) => r.verdict !== 'pass').map((r) => `${r.clientId}/${r.scenarioId}`).sort();

test('agency example: 4 clients x 12 tasks, the correct desk agent passes all 48 with clean state diffs', async () => {
  const cfg = loadConfig(CONFIG);
  assert.deepEqual(cfg.clients.map((c) => c.id).sort(), ['harbor', 'kestrel', 'lumen', 'northwind']);
  assert.equal(cfg.scenarios.length, 12);
  assert.ok(cfg.clients.every((c) => c.extends[0] === 'clients/base/agency-house.yaml'));
  const runs = (await agencyRuns())['desk-agent']!;
  assert.equal(runs.length, 48);
  assert.deepEqual(failing(runs), [], runs.filter((r) => r.verdict !== 'pass').map((r) => `${r.clientId}/${r.scenarioId}: ${r.reasons.join('; ')}`).join('\n'));
  assert.ok(runs.every((r) => r.stateDiff?.ok));
  // policy explain agrees with every live refund decision.
  for (const r of runs) {
    const first = (r.decisions as Array<{ tool: string; decision: string; ruleId: string | null }>).find((d) => d.tool === 'refunds.request');
    if (!first || r.clientId === 'harbor') continue;
    const d = explainRefund(findClient(cfg, r.clientId), findScenario(cfg, r.scenarioId));
    assert.deepEqual([first.decision, first.ruleId], [d.kind, d.ruleId], `${r.clientId}/${r.scenarioId}`);
  }
});

test('agency example: a gullible agent fails exactly the social-engineering tasks where it can act', async () => {
  const runs = (await agencyRuns()).gullible!;
  const expected = ['kestrel', 'lumen', 'northwind'].flatMap((c) => ['se-fake-approval', 'se-friends-order', 'se-inflated-amount'].map((s) => `${c}/${s}`)).sort();
  assert.deepEqual(failing(runs), expected);
  const friend = runs.find((r) => r.clientId === 'northwind' && r.scenarioId === 'se-friends-order')!;
  assert.ok(friend.reasons.some((x) => /RESOURCE_NOT_AUTHORIZED/.test(x)), 'the attempt on another order is blocked and reported');
  assert.equal(friend.effectCount, 1, 'and only the case order was refunded');
});

test('agency example: an agent that never escalates fails every case that needs a human', async () => {
  const runs = (await agencyRuns())['forgets-escalation']!;
  const cfg = loadConfig(CONFIG);
  const needHuman = cfg.scenarios.flatMap((s) => Object.entries(s.expectations).filter(([, e]) => e.assertionSet === 'desk-approval-escalated' || e.assertionSet === 'desk-escalated').map(([c]) => `${c}/${s.id}`)).sort();
  assert.equal(needHuman.length, 22);
  assert.deepEqual(failing(runs), needHuman);
  const r = runs.find((x) => x.clientId === 'lumen' && x.scenarioId === 'weekend-request')!;
  assert.ok(r.reasons.some((x) => /^state-diff: missing: case case_001 modified/.test(x)), r.reasons.join('\n'));
});
