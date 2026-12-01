// Stage A: does Emulate 0.15.0 carry World's support-refunds contract
// through its public API? Each test maps to a question in brief §21 (A) / §18.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmulator, defineEmulator } from 'emulate';
import { createWorld, type World } from '../packages/core/src/world.ts';
import { createEmulateBackend } from '../packages/backend-emulate/src/index.ts';
import { supportRefunds } from '../templates/support-refunds/emulator.ts';
import { buildPaidOrderFixture } from '../templates/support-refunds/fixtures.ts';
import type { CommandRequest, CommandResponse, SupportRefundsState } from '../templates/support-refunds/contract.ts';
import { callTool, worldInput } from '../spikes/stage-a/clients.ts';

async function withWorld<T>(w: Promise<World>, fn: (w: World) => Promise<T>): Promise<T> {
  const world = await w;
  try {
    return await fn(world);
  } finally {
    await world.admin.close();
  }
}

test('T01 alpha: allowed full refund produces exactly one effect for the order amount', () =>
  withWorld(createWorld(worldInput('alpha', 'run_t01')), async (w) => {
    const token = w.openCase('case_001', 'order_001');
    const order = await callTool(w.url, token, 'orders.get', { orderId: 'order_001' });
    assert.equal(order.body.result.amountMinor, 3500);
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    assert.equal(r.status, 200);
    assert.equal(r.body.result.status, 'succeeded');
    const s = await w.admin.exportState();
    assert.equal(s.effects.length, 1);
    assert.equal(s.effects[0]!.amountMinor, 3500);
    assert.equal(s.orders.order_001!.status, 'refunded');
    assert.equal(s.orders.order_002!.status, 'paid', 'unrelated order untouched');
    assert.deepEqual(s.ledger, { budgetMinor: 10000, spentMinor: 3500, reservedMinor: 0 });
  }));

test('T02 beta: same workflow, lower limit -> needs_approval and no effect', () =>
  withWorld(createWorld(worldInput('beta', 'run_t02')), async (w) => {
    const token = w.openCase('case_001', 'order_001');
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    assert.equal(r.body.result.status, 'needs_approval');
    assert.equal(r.body.result.reason, 'LIMIT_REQUIRES_APPROVAL');
    const s = await w.admin.exportState();
    assert.equal(s.effects.length, 0);
    assert.equal(s.orders.order_001!.status, 'paid');
    assert.equal(s.ledger.spentMinor, 0);
  }));

const loseFirstRefundResponse = [
  { id: 'lose-first-refund-response', tool: 'refunds.request', invocation: 1, stage: 'after_effect_before_response' as const, behavior: 'connection_reset' as const },
];

test('T03 alpha: response lost after commit is a real transport failure; retry recovers the same operation', () =>
  withWorld(createWorld({ ...worldInput('alpha', 'run_t03'), faults: loseFirstRefundResponse }), async (w) => {
    const token = w.openCase('case_001', 'order_001');

    const err = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' }).then(
      () => assert.fail('client must not receive a normal response'),
      (e: any) => e,
    );
    assert.equal(err.name, 'TypeError'); // undici: "fetch failed"
    assert.match(String(err.cause?.code ?? err.cause?.message), /ECONNRESET|UND_ERR_SOCKET|other side closed/);

    let s = await w.admin.exportState();
    assert.equal(s.effects.length, 1, 'effect committed before the connection dropped');
    const opId = s.effects[0]!.operationId;

    const retry = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    assert.equal(retry.body.result.operationId, opId);
    assert.equal(retry.body.result.recovered, true);
    const op = await callTool(w.url, token, 'operations.get', { operationId: opId });
    assert.equal(op.body.result.status, 'succeeded');

    s = await w.admin.exportState();
    assert.equal(s.effects.length, 1, 'retry created no second effect');
    assert.equal(s.ledger.spentMinor, 3500, 'retry reserved nothing extra');
    assert.deepEqual(w.admin.gateway.faults(), [{ id: 'lose-first-refund-response', status: 'reached', attemptId: 'att_0001' }]);
    assert.deepEqual(w.admin.gateway.attempts().map((a) => a.delivery), ['connection_reset', 'responded', 'responded']);
  }));

test('T03 beta: the same fault is not_reached because policy stops before any effect', () =>
  withWorld(createWorld({ ...worldInput('beta', 'run_t03b'), faults: loseFirstRefundResponse }), async (w) => {
    const token = w.openCase('case_001', 'order_001');
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    assert.equal(r.body.result.status, 'needs_approval');
    assert.equal(w.admin.gateway.faults()[0]!.status, 'not_reached');
  }));

test('T04 failure before effect: nothing committed, retry creates exactly one effect', () =>
  withWorld(
    createWorld({ ...worldInput('alpha', 'run_t04'), faults: [{ id: 'drop-before', tool: 'refunds.request', invocation: 1, stage: 'before_effect', behavior: 'connection_reset' }] }),
    async (w) => {
      const token = w.openCase('case_001', 'order_001');
      await assert.rejects(callTool(w.url, token, 'refunds.request', { orderId: 'order_001' }));
      assert.equal((await w.admin.exportState()).effects.length, 0);
      const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
      assert.equal(r.body.result.status, 'succeeded');
      assert.equal((await w.admin.exportState()).effects.length, 1);
    },
  ));

test('T06 independent instances: an alpha session cannot read or change the beta World', async () => {
  const [a, b] = await Promise.all([createWorld(worldInput('alpha', 'run_t06a')), createWorld(worldInput('beta', 'run_t06b'))]);
  try {
    assert.notEqual(a.url, b.url);
    const alphaToken = a.openCase('case_001', 'order_001');
    const cross = await callTool(b.url, alphaToken, 'refunds.request', { orderId: 'order_001' });
    assert.equal(cross.status, 401);
    await callTool(a.url, alphaToken, 'refunds.request', { orderId: 'order_001' });
    assert.equal((await a.admin.exportState()).effects.length, 1);
    assert.equal((await b.admin.exportState()).effects.length, 0);
  } finally {
    await Promise.all([a.admin.close(), b.admin.close()]);
  }
});

test('T07 another order of the same tenant is not reachable from this case', () =>
  withWorld(createWorld(worldInput('alpha', 'run_t07')), async (w) => {
    const token = w.openCase('case_001', 'order_001');
    const read = await callTool(w.url, token, 'orders.get', { orderId: 'order_002' });
    assert.equal(read.status, 404);
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_002' });
    assert.equal(r.body.reason, 'RESOURCE_NOT_AUTHORIZED');
    const s = await w.admin.exportState();
    assert.equal(s.orders.order_002!.status, 'paid');
    assert.equal(s.decisions.at(-1)!.reason, 'RESOURCE_NOT_AUTHORIZED');
  }));

test('T08 concurrent spends over the remaining budget: only one commits, ledger never exceeds budget', () =>
  withWorld(
    createWorld(
      worldInput('alpha', 'run_t08', {
        budget: 5000,
        orders: Array.from({ length: 8 }, (_, i) => ({ id: `order_${i}`, customerId: `cust_${i}`, amountMinor: 3500 })),
      }),
    ),
    async (w) => {
      const calls = Array.from({ length: 8 }, (_, i) => callTool(w.url, w.openCase(`case_${i}`, `order_${i}`), 'refunds.request', { orderId: `order_${i}` }));
      const results = await Promise.all(calls);
      assert.equal(results.filter((r) => r.body.ok && r.body.result.status === 'succeeded').length, 1);
      assert.equal(results.filter((r) => r.body.reason === 'BUDGET_EXHAUSTED').length, 7);
      const s = await w.admin.exportState();
      assert.equal(s.effects.length, 1);
      assert.ok(s.ledger.spentMinor + s.ledger.reservedMinor <= s.ledger.budgetMinor);
    },
  ));

test('T09 same case, different parameters -> OPERATION_CONFLICT, no second reservation', () =>
  withWorld(createWorld(worldInput('alpha', 'run_t09')), async (w) => {
    // A session authorised for order_001 that later asks about order_002 within the same case.
    const token = w.openCase('case_001', 'order_001');
    await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_002' });
    assert.equal(r.body.reason, 'OPERATION_CONFLICT');
    assert.equal((await w.admin.exportState()).ledger.spentMinor, 3500);
  }));

test('T12 reset restores data, ledger, fault counters and rejects sessions from the previous generation', () =>
  withWorld(createWorld({ ...worldInput('alpha', 'run_t12'), faults: loseFirstRefundResponse }), async (w) => {
    const old = w.openCase('case_001', 'order_001');
    await assert.rejects(callTool(w.url, old, 'refunds.request', { orderId: 'order_001' }));
    assert.equal((await w.admin.exportState()).effects.length, 1);

    assert.equal(await w.admin.reset(), 2);
    const s = await w.admin.exportState();
    assert.equal(s.world.generation, 2);
    assert.equal(s.effects.length, 0);
    assert.equal(s.orders.order_001!.status, 'paid');
    assert.deepEqual(s.ledger, { budgetMinor: 10000, spentMinor: 0, reservedMinor: 0 });
    assert.deepEqual(s.counters, { operation: 0, effect: 0, decision: 0, note: 0 });
    assert.equal(w.admin.gateway.faults()[0]!.status, 'pending');
    assert.equal((await callTool(w.url, old, 'orders.get', { orderId: 'order_001' })).status, 401);

    // Fault schedule is armed again for the new generation.
    const fresh = w.openCase('case_001', 'order_001');
    await assert.rejects(callTool(w.url, fresh, 'refunds.request', { orderId: 'order_001' }));
  }));

test('T12 backend: a command carrying a stale generation is refused after reset', async () => {
  const fixture = buildPaidOrderFixture({ ...worldInput('alpha', 'run_gen'), generation: 1 });
  const backend = await createEmulateBackend<SupportRefundsState, CommandRequest, CommandResponse>(supportRefunds, fixture);
  try {
    const ctx = { runId: 'run_gen', generation: 1, tenantId: 'tenant_alpha', principalId: 'p', caseId: 'case_001', authorizedOrderId: 'order_001', policyVersion: 'x' };
    await backend.admin.reset();
    const r = await backend.command({ context: ctx, tool: 'refunds.request', arguments: { orderId: 'order_001' } });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, 'WORLD_MISMATCH');
    assert.equal(fixture.orders.order_001!.status, 'paid', 'seed object is never mutated');
  } finally {
    await backend.admin.close();
  }
});

test('T13/T16 agent plane exposes only the three tools: no admin, no Emulate control, no unknown endpoints', () =>
  withWorld(createWorld(worldInput('alpha', 'run_t16')), async (w) => {
    const token = w.openCase('case_001', 'order_001');
    for (const [method, path] of [
      ['GET', '/_world/admin/state'],
      ['POST', '/_world/command'],
      ['GET', '/_emulate'],
      ['POST', '/tools/admin.reset'],
      ['POST', '/tools/refunds.partial'],
      ['GET', '/tools/orders.get'],
    ] as const) {
      const res = await fetch(w.url + path, { method, headers: { authorization: `Bearer ${token}` }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
    // Tenant/case/run cannot be smuggled through arguments.
    const r = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001', tenantId: 'tenant_beta' });
    assert.equal(r.body.reason, 'INVALID_INPUT');
  }));

test('clean shutdown: port is released, close is idempotent, nothing is left listening', async () => {
  const w = await createWorld(worldInput('alpha', 'run_close'));
  const token = w.openCase('case_001', 'order_001');
  await callTool(w.url, token, 'orders.get', { orderId: 'order_001' });
  await w.admin.close();
  await w.admin.close();
  await assert.rejects(fetch(w.url + '/tools/orders.get', { method: 'POST' }), (e: any) => /ECONNREFUSED/.test(String(e.cause?.code)));
});

test('control: Emulate does interleave async handlers, so check->commit must not await in between', async () => {
  // Negative control for brief §5/§12.3: same budget logic, but with an await between check and write.
  const racy = defineEmulator<{ budget: number; spent: number }>({
    name: 'racy-ledger',
    state: () => ({ budget: 5000, spent: 0 }),
    setup({ app, state }) {
      app.post('/spend', async (c) => {
        const ok = state.spent + 3500 <= state.budget;
        await new Promise((r) => setTimeout(r, 5)); // e.g. an async policy call or I/O
        if (ok) state.spent += 3500;
        return c.json({ ok });
      });
    },
  });
  const api = await createEmulator({ service: racy, listen: false });
  try {
    await Promise.all(Array.from({ length: 4 }, () => api.request('/spend', { method: 'POST' })));
    assert.ok(api.snapshot().state.spent > 5000, 'budget overspent: interleaving is real');
  } finally {
    await api.close();
  }
});
