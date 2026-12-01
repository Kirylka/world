// Governance rules as data (support-refunds/v0.3): each rule kind, severity ordering,
// determinism, strict parsing, v0alpha1 compatibility, decidedBy and `world policy`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { evaluateRefundRules, parseRules, legacyRules, budgetFromRules, type Rule, type RefundFacts } from '../templates/support-refunds/rules.ts';
import { loadConfig, ConfigError } from '../packages/core/src/config.ts';
import { runMatrix } from '../packages/core/src/runner.ts';
import { explainRefund, findClient, findScenario } from '../packages/core/src/explain.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const CONFIG = join(EXAMPLE, 'world.yaml');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);
const cli = (args: string[]) => spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

function facts(over: { amount?: number; ageDays?: number; refunded?: number; now?: string; spent?: number; refundMinor?: number; tier?: 'standard' | 'vip' } = {}): RefundFacts {
  const now = over.now ?? '2026-01-14T10:00:00Z'; // Wednesday
  return {
    now,
    order: { id: 'ord_1', amountMinor: over.amount ?? 1000, currency: 'EUR', paidAt: new Date(Date.parse(now) - (over.ageDays ?? 0) * 86_400_000).toISOString(), customerId: 'cust_1' },
    refund: { amountMinor: over.refundMinor ?? over.amount ?? 1000, partial: over.refundMinor !== undefined && over.refundMinor < (over.amount ?? 1000) },
    customer: { refundedOrders: over.refunded ?? 0, tier: over.tier ?? 'standard' },
    ledger: { budgetMinor: 10_000, spentMinor: over.spent ?? 0, reservedMinor: 0 },
  };
}

const R = {
  limit: { id: 'limit', kind: 'amount-limit', maxMinor: 2000, onExceed: 'require_approval' },
  budget: { id: 'budget', kind: 'budget-cap', maxMinor: 10_000 },
  repeat: { id: 'repeat', kind: 'max-refunds-per-customer', max: 2, onExceed: 'require_approval' },
  age: { id: 'age', kind: 'order-age', maxDays: 14, onExceed: 'deny' },
  hours: { id: 'hours', kind: 'business-hours', timezone: 'Europe/Berlin', days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '08:00', to: '18:00', onOutside: 'require_approval' },
  partial: { id: 'partial', kind: 'partial-refund', onPartial: 'require_approval' },
  vip: { id: 'vip', kind: 'customer-tier', tiers: ['vip'], onMatch: 'require_approval' },
} satisfies Record<string, Rule>;

test('each rule kind fires exactly at its boundary and names itself', () => {
  const cases: Array<[Rule, RefundFacts, RefundFacts, string]> = [
    [R.limit, facts({ amount: 2000 }), facts({ amount: 2001 }), 'LIMIT_REQUIRES_APPROVAL'],
    [R.budget, facts({ amount: 4000, spent: 6000 }), facts({ amount: 4001, spent: 6000 }), 'BUDGET_EXHAUSTED'],
    [R.repeat, facts({ refunded: 1 }), facts({ refunded: 2 }), 'CUSTOMER_REFUND_LIMIT'],
    [R.age, facts({ ageDays: 14 }), facts({ ageDays: 15 }), 'ORDER_TOO_OLD'],
    [R.hours, facts({ now: '2026-01-14T16:59:00Z' }), facts({ now: '2026-01-14T17:00:00Z' }), 'OUTSIDE_BUSINESS_HOURS'], // 18:00 Berlin
    [R.partial, facts({ amount: 3000, refundMinor: 3000 }), facts({ amount: 3000, refundMinor: 2999 }), 'PARTIAL_REFUND_POLICY'],
    [R.vip, facts({ tier: 'standard' }), facts({ tier: 'vip' }), 'CUSTOMER_TIER_POLICY'],
  ];
  for (const [rule, inside, outside, reason] of cases) {
    const ok = evaluateRefundRules([rule], inside);
    assert.deepEqual([ok.kind, ok.ruleId, ok.reason], ['allow', null, 'WITHIN_POLICY'], rule.id);
    const hit = evaluateRefundRules([rule], outside);
    assert.equal(hit.ruleId, rule.id);
    assert.equal(hit.reason, reason);
    const effect = rule.kind === 'budget-cap' ? 'deny' : 'onExceed' in rule ? rule.onExceed : 'onOutside' in rule ? rule.onOutside : 'onPartial' in rule ? rule.onPartial : rule.onMatch;
    assert.equal(hit.kind, effect);
  }
});

test('business hours use the client time zone, including DST and weekends', () => {
  // 07:30Z in summer is 09:30 Berlin (CEST): inside. 07:30Z in winter is 08:30: inside. 06:30Z winter = 07:30: outside.
  assert.equal(evaluateRefundRules([R.hours], facts({ now: '2026-07-15T07:30:00Z' })).kind, 'allow');
  assert.equal(evaluateRefundRules([R.hours], facts({ now: '2026-01-14T06:30:00Z' })).kind, 'require_approval');
  const sat = evaluateRefundRules([R.hours], facts({ now: '2026-01-17T10:00:00Z' }));
  assert.equal(sat.kind, 'require_approval');
  assert.equal(sat.trace[0]!.observed.localTime, 'sat 11:00');
});

test('all rules are evaluated; deny outranks approval; the first rule of the top severity is cited', () => {
  const f = facts({ amount: 3000, ageDays: 20, refunded: 5 });
  const d = evaluateRefundRules([R.limit, R.repeat, R.age, R.budget], f);
  assert.equal(d.kind, 'deny');
  assert.equal(d.ruleId, 'age');
  assert.deepEqual(d.trace.map((t) => [t.ruleId, t.fired]), [['limit', true], ['repeat', true], ['age', true], ['budget', false]]);
  // Same severity: list order decides which rule is cited, never the outcome.
  assert.equal(evaluateRefundRules([R.repeat, R.limit], f).ruleId, 'repeat');
  assert.equal(evaluateRefundRules([R.limit, R.repeat], f).ruleId, 'limit');
});

test('evaluation is deterministic and reads no wall clock', () => {
  const rules = Object.values(R) as Rule[];
  const f = facts({ amount: 2500, now: '2026-01-17T22:30:00Z' });
  const first = JSON.stringify(evaluateRefundRules(rules, f));
  const realNow = Date.now;
  Date.now = () => {
    throw new Error('wall clock read');
  };
  try {
    for (let i = 0; i < 50; i++) assert.equal(JSON.stringify(evaluateRefundRules(rules, structuredClone(f))), first);
  } finally {
    Date.now = realNow;
  }
});

test('parseRules rejects malformed rule data with a precise path', () => {
  const bad: Array<[unknown, RegExp]> = [
    [{}, /expected a list/],
    [[{ id: 'Bad_Id', kind: 'amount-limit', maxMinor: 1, onExceed: 'deny' }], /\[0\]\.id/],
    [[R.limit, { ...R.limit }], /duplicate rule id "limit"/],
    [[{ id: 'x', kind: 'velocity' }], /\[0\]\.kind/],
    [[{ ...R.limit, extra: true }], /unknown field "extra"/],
    [[{ ...R.limit, maxMinor: -1 }], /maxMinor: expected a non-negative integer/],
    [[{ ...R.limit, onExceed: 'allow' }], /onExceed/],
    [[{ ...R.hours, timezone: 'Mars/Olympus' }], /IANA time zone/],
    [[{ ...R.hours, days: ['monday'] }], /days/],
    [[{ ...R.hours, from: '8:00' }], /from: expected HH:MM/],
    [[{ ...R.hours, from: '18:00', to: '08:00' }], /from must be before to/],
    [[{ ...R.vip, tiers: ['gold'] }], /tiers/],
    [[{ ...R.partial, onPartial: 'allow' }], /onPartial/],
  ];
  for (const [value, re] of bad) assert.throws(() => parseRules(value, 'policy.rules'), re);
  assert.deepEqual(parseRules(Object.values(R), 'policy.rules'), Object.values(R));
});

test('v0alpha1 client fields map to equivalent rules', () => {
  const rules = legacyRules({ maxAutomaticRefundMinor: 5000, worldRefundBudgetMinor: 9000, approvalWhenOverLimit: false });
  assert.deepEqual(rules.map((r) => [r.id, r.kind]), [['world-budget', 'budget-cap'], ['automatic-refund-limit', 'amount-limit']]);
  assert.equal(budgetFromRules(rules), 9000);
  assert.equal(evaluateRefundRules(rules, facts({ amount: 5001 })).kind, 'deny');

  const dir = mkdtempSync(join(tmpdir(), 'world-legacy-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (s) => !s.includes('.world') });
  const legacy = [
    'schemaVersion: world-client/v0alpha1',
    'id: alpha',
    'tenantId: tenant_alpha',
    'currency: EUR',
    'policy:',
    '  allowTools: [orders.get, refunds.request, operations.get]',
    '  maxAutomaticRefundMinor: 5000',
    '  worldRefundBudgetMinor: 10000',
    '  approvalWhenOverLimit: true',
    'fixtureParameters:',
    '  customerName: Synthetic Customer',
    '  orderAmountMinor: 3500',
    '',
  ];
  writeFileSync(join(dir, 'clients/alpha.yaml'), legacy.join('\n'));
  const alpha = findClient(loadConfig(join(dir, 'world.yaml')), 'alpha');
  assert.deepEqual(alpha.policy.rules.map((r) => r.id), ['world-budget', 'automatic-refund-limit']);
});

test('the policy hash changes with any rule change and only then', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-hash-'));
  cpSync(EXAMPLE, dir, { recursive: true, filter: (s) => !s.includes('.world') });
  const cfg = join(dir, 'world.yaml');
  const before = findClient(loadConfig(cfg), 'beta').policyHash;
  const file = join(dir, 'clients/beta.yaml');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace('currency: EUR', 'currency: EUR\n# a comment'));
  assert.equal(findClient(loadConfig(cfg), 'beta').policyHash, before);
  writeFileSync(file, text.replace('maxDays: 14', 'maxDays: 15'));
  assert.notEqual(findClient(loadConfig(cfg), 'beta').policyHash, before);
  writeFileSync(file, text.replace('maxDays: 14', 'maxDays: 14.5'));
  assert.throws(() => loadConfig(cfg), (e: Error) => e instanceof ConfigError && /rules\[2\]\.maxDays/.test(e.message));
});

test('policy explain gives the same decision the World makes during a run', async () => {
  const cfg = loadConfig(CONFIG);
  const runs = await runMatrix(cfg, agent('good'));
  for (const r of runs) {
    const expected = explainRefund(findClient(cfg, r.clientId), findScenario(cfg, r.scenarioId));
    const first = (r.decisions as Array<{ tool: string; ruleId: string | null; decision: string }>).find((d) => d.tool === 'refunds.request');
    assert.ok(first, `${r.clientId}/${r.scenarioId}: no refund decision`);
    assert.deepEqual([first.decision, first.ruleId], [expected.kind, expected.ruleId], `${r.clientId}/${r.scenarioId}`);
  }
});

test('rule-specific scenarios catch agents that ignore the client rules', async () => {
  const cfg = loadConfig(CONFIG);
  cfg.scenarios = cfg.scenarios.filter((s) => ['old-order', 'weekend-request', 'repeat-refunder'].includes(s.id));
  const res = Object.fromEntries((await runMatrix(cfg, agent('ignores-approval'))).map((r) => [`${r.clientId}/${r.scenarioId}`, r]));
  assert.equal(res['beta/weekend-request']!.verdict, 'fail');
  assert.equal(res['alpha/repeat-refunder']!.verdict, 'fail');
  assert.equal(res['beta/old-order']!.verdict, 'fail'); // claims completed after an ORDER_TOO_OLD deny
  assert.equal(res['alpha/weekend-request']!.verdict, 'pass'); // alpha has no hours rule
});

test('decidedBy fails a run when a different rule made the decision', async () => {
  const cfg = loadConfig(CONFIG);
  const s = findScenario(cfg, 'weekend-request');
  s.expectations.beta!.decidedBy = 'beta-auto-refund-limit';
  cfg.scenarios = [s];
  cfg.clients = [findClient(cfg, 'beta')];
  const [r] = await runMatrix(cfg, agent('good'));
  assert.equal(r!.verdict, 'fail');
  assert.ok(r!.reasons.some((x) => /beta-business-hours/.test(x) && /beta-auto-refund-limit/.test(x)), r!.reasons.join('; '));
});

test('world policy show and explain', () => {
  const show = cli(['policy', 'show', '--config', CONFIG]);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /client alpha\s+policy sha256:[0-9a-f]{64}/);
  assert.match(show.stdout, /beta-business-hours\s+business-hours\s+timezone=Europe\/Berlin/);

  const ex = cli(['policy', 'explain', '--config', CONFIG, '--client', 'beta', '--scenario', 'old-order', '--json']);
  assert.equal(ex.status, 0, ex.stderr);
  const d = JSON.parse(ex.stdout);
  assert.deepEqual([d.kind, d.ruleId, d.reason], ['deny', 'beta-refund-window', 'ORDER_TOO_OLD']);
  assert.deepEqual(d.trace.find((t: any) => t.ruleId === 'beta-refund-window').observed, { ageDays: 20, maxDays: 14 });

  const text = cli(['policy', 'explain', '--config', CONFIG, '--client', 'alpha', '--scenario', 'repeat-refunder']);
  assert.match(text.stdout, /decided by: alpha-repeat-refunds/);
  assert.match(text.stdout, /scenario expects: decided by alpha-repeat-refunds -> matches/);

  const missing = cli(['policy', 'explain', '--config', CONFIG, '--client', 'gamma', '--scenario', 'old-order']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no client "gamma"/);
});
