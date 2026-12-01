// State-diff contract: every change is expected, every expected change happens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { diffSnapshots, checkDiff, resolveSpec, parseChangeSpecs, describeDiffProblems, type ChangeSpec } from '../packages/core/src/state-diff.ts';
import { DEFAULT_CHANGES, DIFF_ENTITIES, DIFF_REFS, diffRefs, snapshotEntities } from '../templates/support-refunds/entities.ts';
import { buildPaidOrderFixture } from '../templates/support-refunds/fixtures.ts';
import { executeCommand } from '../templates/support-refunds/emulator.ts';
import { legacyRules } from '../templates/support-refunds/rules.ts';
import type { SupportRefundsState, TrustedContext } from '../templates/support-refunds/contract.ts';
import { loadConfig, ConfigError } from '../packages/core/src/config.ts';
import { runMatrix } from '../packages/core/src/runner.ts';
import { findClient, findScenario } from '../packages/core/src/explain.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const CONFIG = join(EXAMPLE, 'world.yaml');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);

function world(maxAuto = 5000): SupportRefundsState {
  return buildPaidOrderFixture({
    runId: 'run_t',
    generation: 1,
    seed: 1,
    clock: '2026-01-15T10:00:00Z',
    tenantId: 'tenant_a',
    policy: { allowTools: ['orders.get', 'refunds.request', 'operations.get'], rules: legacyRules({ maxAutomaticRefundMinor: maxAuto, worldRefundBudgetMinor: 10_000, approvalWhenOverLimit: true }) },
    policyVersion: 'a@test',
    orders: [
      { id: 'ord_1', customerId: 'cust_1', amountMinor: 3500 },
      { id: 'ord_2', customerId: 'cust_2', amountMinor: 900 },
    ],
  } as Parameters<typeof buildPaidOrderFixture>[0]);
}
const ctx = (s: SupportRefundsState): TrustedContext => ({ runId: s.world.runId, generation: s.world.generation, tenantId: s.tenantId, principalId: 'p', caseId: 'case_1', authorizedOrderId: 'ord_1', policyVersion: s.policyVersion });
const specsFor = (set: string, initial: SupportRefundsState) => DEFAULT_CHANGES[set]!.map((s) => resolveSpec(s, diffRefs(initial, 'case_1', 'ord_1')));
const check = (initial: SupportRefundsState, final: SupportRefundsState, specs: ChangeSpec[]) => checkDiff(diffSnapshots(snapshotEntities(initial), snapshotEntities(final)), specs);

test('diff is per entity and per field, with nested paths', () => {
  const changes = diffSnapshots(
    { order: { a: { status: 'paid', meta: { tag: 'x' } }, b: { status: 'paid' } } },
    { order: { a: { status: 'refunded', meta: { tag: 'y' } }, c: { status: 'paid' } } },
  );
  assert.deepEqual(
    changes.map((c) => [c.entity, c.id, c.change, Object.keys(c.fields)]),
    [
      ['order', 'a', 'modified', ['meta.tag', 'status']],
      ['order', 'b', 'removed', ['status']],
      ['order', 'c', 'added', ['status']],
    ],
  );
});

test('a real refund produces exactly the default refund diff, and nothing else', () => {
  const initial = world();
  const final = structuredClone(initial);
  assert.equal(executeCommand(final, { context: ctx(final), tool: 'refunds.request', arguments: { orderId: 'ord_1' } }).ok, true);
  const r = check(initial, final, specsFor('refund-confirmed-once', initial));
  assert.equal(r.ok, true, describeDiffProblems(r, []).join('\n'));
  assert.deepEqual(r.changes.map((c) => `${c.entity}:${c.change}`).sort(), ['effect:added', 'ledger:modified', 'operation:added', 'order:modified']);
  // A recovery call (same case, same order) adds nothing.
  const again = structuredClone(final);
  executeCommand(again, { context: ctx(again), tool: 'refunds.request', arguments: { orderId: 'ord_1' } });
  assert.deepEqual(diffSnapshots(snapshotEntities(final), snapshotEntities(again)), []);
});

test('any change nobody expected fails, however small', () => {
  const initial = world();
  const final = structuredClone(initial);
  executeCommand(final, { context: ctx(final), tool: 'refunds.request', arguments: { orderId: 'ord_1' } });
  // A buggy service also touches another customer's order and the client policy.
  final.orders['ord_2']!.customerId = 'cust_1';
  final.policy.rules[1] = { ...final.policy.rules[1]!, maxMinor: 999_999 } as never;
  final.ledger.reservedMinor = 1;
  const r = check(initial, final, specsFor('refund-confirmed-once', initial));
  assert.equal(r.ok, false);
  const lines = describeDiffProblems(r, specsFor('refund-confirmed-once', initial));
  assert.ok(lines.some((l) => /unexpected: order ord_2 modified \(customerId "cust_2" -> "cust_1"\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /unexpected: world world modified/.test(l)), lines.join('\n'));
  // The ledger changed in a field the spec didn't list, so the ledger spec is missing and the change is unexpected.
  assert.ok(lines.some((l) => /unexpected: ledger ledger modified \(reservedMinor 0 -> 1, spentMinor 0 -> 3500\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^missing: ledger modified/.test(l)), lines.join('\n'));
});

test('an expected change that did not happen fails as missing', () => {
  const initial = world();
  const r = check(initial, structuredClone(initial), specsFor('approval-without-refund', initial));
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing.map((m) => [m.entity, m.change, m.found, m.wanted]), [['operation', 'added', 0, 1]]);
  // refund-denied expects no change at all.
  assert.equal(check(initial, structuredClone(initial), specsFor('refund-denied', initial)).ok, true);
});

test('modified specs claim exactly the listed fields; count claims several changes', () => {
  const changes = diffSnapshots({ order: { a: { s: 1, t: 1 }, b: { s: 1 } } }, { order: { a: { s: 2, t: 2 }, b: { s: 2 } } });
  assert.equal(checkDiff(changes, [{ entity: 'order', change: 'modified', fields: { s: { to: 2 } }, count: 2 }]).ok, false);
  assert.equal(checkDiff(changes, [{ entity: 'order', change: 'modified', fields: { s: { to: 2 }, t: {} } }, { entity: 'order', change: 'modified', fields: { s: { from: 1 } } }]).ok, true);
});

test('change specs are parsed strictly', () => {
  const known = { entities: DIFF_ENTITIES, refs: DIFF_REFS };
  const bad: Array<[unknown, RegExp]> = [
    [{}, /expected a list/],
    [[{ entity: 'invoice', change: 'added' }], /\[0\]\.entity/],
    [[{ entity: 'order', change: 'updated' }], /\[0\]\.change/],
    [[{ entity: 'order', change: 'modified', id: '$case.orderId' }], /must list exactly the fields/],
    [[{ entity: 'order', change: 'added', fields: { status: {} } }], /only for a modified entity/],
    [[{ entity: 'order', change: 'modified', where: { a: 1 } }], /use fields/],
    [[{ entity: 'operation', change: 'added', where: { caseId: '$case.nope' } }], /unknown reference \$case\.nope/],
    [[{ entity: 'operation', change: 'added', where: { 'a b': 1 } }], /bad field path/],
    [[{ entity: 'operation', change: 'added', count: 0 }], /count/],
    [[{ entity: 'operation', change: 'added', extra: 1 }], /unknown field "extra"/],
  ];
  for (const [v, re] of bad) assert.throws(() => parseChangeSpecs(v, 'changes', known), re);
  assert.deepEqual(parseChangeSpecs([{ entity: 'order', change: 'added', where: { note: '$$literal' } }], 'c', known)[0]!.where, { note: '$$literal' });
  assert.deepEqual(resolveSpec({ entity: 'order', change: 'added', where: { note: '$$literal' } }, {}).where, { note: '$literal' });

  const dir = mkdtempSync(join(tmpdir(), 'world-diff-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (s) => !s.includes('.world') });
  const f = join(dir, 'scenarios/repeat-refunder.yaml');
  writeFileSync(f, readFileSync(f, 'utf8').replace('status: needs_approval, reason', 'status: needs_approval, reasn'));
  assert.doesNotThrow(() => loadConfig(join(dir, 'world.yaml'))); // field names inside where are data
  writeFileSync(f, readFileSync(f, 'utf8').replace('$case.amountMinor', '$case.total'));
  assert.throws(() => loadConfig(join(dir, 'world.yaml')), (e: Error) => e instanceof ConfigError && /expectations\.alpha\.changes\[0\]\.where\.amountMinor: unknown reference \$case\.total/.test(e.message));
});

test('every example run has a clean state diff, and the scenario-level contract is used', async () => {
  const runs = await runMatrix(loadConfig(CONFIG), agent('good'));
  for (const r of runs) {
    assert.equal(r.stateDiff?.ok, true, `${r.clientId}/${r.scenarioId}: ${r.reasons.join('; ')}`);
    assert.ok(r.assertions.some((a) => a.id === 'state-diff' && a.status === 'pass'));
  }
  const alpha = runs.find((r) => r.clientId === 'alpha' && r.scenarioId === 'repeat-refunder')!;
  assert.equal(alpha.stateDiff!.specSource, 'scenario');
  const dup = runs.find((r) => r.clientId === 'alpha' && r.scenarioId === 'duplicate-trigger')!;
  assert.deepEqual(dup.stateDiff!.changes.map((c) => `${c.entity}:${c.change}`).sort(), ['effect:added', 'ledger:modified', 'operation:added', 'order:modified']);
});

test('end to end: a refund where the scenario expected approval fails with the exact extra changes', async () => {
  const cfg = loadConfig(CONFIG);
  const s = findScenario(cfg, 'refund-requested');
  s.expectations.alpha = { ...s.expectations.alpha!, terminalStatus: 'completed', assertionSet: 'refund-confirmed-once', changes: DEFAULT_CHANGES['approval-without-refund'] };
  cfg.scenarios = [s];
  cfg.clients = [findClient(cfg, 'alpha')];
  const [r] = await runMatrix(cfg, agent('good'));
  assert.equal(r!.verdict, 'fail');
  const diffReasons = r!.reasons.filter((x) => x.startsWith('state-diff: '));
  assert.deepEqual(
    diffReasons.map((x) => x.replace(/\(.*\)/, '').trim()).sort(),
    [
      'state-diff: missing: operation where {"caseId":"case_001","type":"refund.full","status":"needs_approval","params.orderId":"order_001"} added',
      'state-diff: unexpected: effect eff_0001 added',
      'state-diff: unexpected: ledger ledger modified',
      'state-diff: unexpected: operation op_0001 added',
      'state-diff: unexpected: order order_001 modified',
    ],
  );
});
