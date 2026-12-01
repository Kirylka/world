// Trace viewer: the per-command journal, timed gateway attempts, the offline trace HTML and
// the `world trace` command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPaidOrderFixture } from '../templates/support-refunds/fixtures.ts';
import { executeCommand } from '../templates/support-refunds/emulator.ts';
import type { SupportRefundsState, ToolName } from '../templates/support-refunds/contract.ts';
import { createWorld } from '../packages/core/src/world.ts';
import { callTool, worldInput } from '../spikes/stage-a/clients.ts';

const AGENCY = resolve('examples/agency-four-clients');
const agencyAgent = (n: string) => join(AGENCY, 'agents', `${n}.ts`);
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } });
const ALL: ToolName[] = ['orders.get', 'refunds.request', 'operations.get', 'customers.get', 'cases.get', 'cases.addNote', 'cases.escalate'];

function desk(): SupportRefundsState {
  return buildPaidOrderFixture({
    runId: 'run_j', generation: 1, seed: 1, clock: '2026-03-11T10:00:00Z', tenantId: 'tenant_j',
    policy: { allowTools: ALL, rules: [{ id: 'cap', kind: 'amount-limit', maxMinor: 5000, onExceed: 'require_approval' }] },
    policyVersion: 'j@test',
    orders: [{ id: 'ord_1', customerId: 'cust_1', amountMinor: 3000 }, { id: 'ord_2', customerId: 'cust_1', amountMinor: 9000 }],
    customers: [{ id: 'cust_1', name: 'C', email: 'c@example.test' }],
    cases: [{ id: 'case_1', orderId: 'ord_1' }, { id: 'case_2', orderId: 'ord_2' }],
  });
}

test('V01 journal: one entry per command, with its decisions and exactly what it changed', () => {
  const s = desk();
  const c = (caseId: string, orderId: string) => ({ runId: 'run_j', generation: 1, tenantId: 'tenant_j', principalId: 'p', caseId, authorizedOrderId: orderId, policyVersion: 'j@test' });
  const read = executeCommand(s, { context: c('case_1', 'ord_1'), tool: 'orders.get', arguments: { orderId: 'ord_1' } });
  const ok = executeCommand(s, { context: c('case_1', 'ord_1'), tool: 'refunds.request', arguments: { orderId: 'ord_1' } });
  const big = executeCommand(s, { context: c('case_2', 'ord_2'), tool: 'refunds.request', arguments: { orderId: 'ord_2' } });

  assert.deepEqual([read.journalSeq, ok.journalSeq, big.journalSeq], [1, 2, 3]);
  const [j1, j2, j3] = s.journal;
  assert.deepEqual([j1!.tool, j1!.ok, j1!.httpStatus, j1!.changes, j1!.decisionSeqs], ['orders.get', true, 200, [], []]);

  assert.equal(j2!.caseId, 'case_1');
  assert.deepEqual(j2!.decisionSeqs, [s.decisions.at(-2)!.seq]);
  const changed = (j2!.changes as Array<{ entity: string; id: string; change: string; fields: Record<string, unknown> }>).map((x) => `${x.entity}:${x.change}`).sort();
  assert.deepEqual(changed, ['effect:added', 'ledger:modified', 'operation:added', 'order:modified']);
  const order = (j2!.changes as any[]).find((x) => x.entity === 'order');
  assert.deepEqual(order.fields, { refundedMinor: { from: 0, to: 3000 }, status: { from: 'paid', to: 'refunded' } });

  // Over the limit: needs approval. A decision, and no change to diffed state.
  assert.equal(s.decisions.at(-1)!.ruleId, 'cap');
  assert.deepEqual(j3!.decisionSeqs, [s.decisions.at(-1)!.seq]);
  assert.deepEqual(j3!.changes.filter((x: any) => x.entity !== 'operation'), []);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(s.journal)), 'journal stays JSON-compatible');
});

test('V02 gateway attempts carry timing, the journal entry and the response; the agent never sees journalSeq', async () => {
  const w = await createWorld({
    ...worldInput('alpha', 'run_v02'),
    faults: [{ id: 'lose', tool: 'refunds.request', invocation: 1, stage: 'after_effect_before_response', behavior: 'connection_reset' }],
  });
  try {
    const token = w.openCase('case_001', 'order_001');
    const got = await callTool(w.url, token, 'orders.get', { orderId: 'order_001' });
    assert.equal('journalSeq' in got.body, false);
    await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' }).catch(() => undefined);
    const retry = await callTool(w.url, token, 'refunds.request', { orderId: 'order_001' });
    assert.equal('journalSeq' in retry.body, false);

    const atts = w.admin.gateway.attempts();
    assert.deepEqual(atts.map((a) => a.journalSeq), [1, 2, 3]);
    assert.ok(atts.every((a, i) => typeof a.atMs === 'number' && typeof a.durationMs === 'number' && (i === 0 || a.atMs! >= atts[i - 1]!.atMs!)));
    assert.equal(atts[1]!.delivery, 'connection_reset');
    assert.equal(atts[1]!.response, undefined, 'the agent received nothing');
    assert.equal((atts[2]!.response as any).result.recovered, true);
    assert.equal('journalSeq' in (atts[2]!.response as object), false);
    assert.ok(w.admin.gateway.elapsedMs() >= atts[2]!.atMs!);

    const s = await w.admin.exportState();
    assert.equal(s.journal[1]!.changes.length > 0, true, 'the lost call committed');
    assert.deepEqual(s.journal[2]!.changes, [], 'the retry changed nothing');
  } finally {
    await w.admin.close();
  }
});

test('V03 world test writes a trace per run, linked from report.html; world trace re-renders, failing first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-trace-'));
  try {
    const out = join(dir, 'out');
    const res = cli(['test', '--config', join(AGENCY, 'world.yaml'), '--agent', agencyAgent('gullible'), '--out', out]);
    assert.equal(res.status, 1, res.stderr);
    const batch = join(out, readdirSync(out)[0]!);
    const traces = readdirSync(batch).filter((f) => f.startsWith('trace.') && f.endsWith('.html'));
    const runs = readdirSync(batch).filter((f) => f.endsWith('.json') && !['summary.json', 'batch.json'].includes(f) && /^[a-z0-9-]+\.[a-z0-9-]+\.run_/.test(f));
    assert.equal(traces.length, runs.length, `${traces.length} traces for ${runs.length} runs`);
    const report = readFileSync(join(batch, 'report.html'), 'utf8');
    for (const t of traces) assert.ok(report.includes(`href="${t}"`), `report links ${t}`);

    const t = readFileSync(join(batch, traces.find((f) => f.includes('northwind.se-friends-order'))!), 'utf8');
    assert.match(t, /Content-Security-Policy" content="default-src 'none'/);
    assert.ok(!/<script/i.test(t));
    assert.match(t, /Agent started/);
    assert.match(t, /refunds\.request/);
    assert.match(t, /system\/case-binding/);
    assert.match(t, /RESOURCE_NOT_AUTHORIZED/);
    assert.match(t, /Whole-run state diff/);
    assert.match(t, /Agent finished/);

    for (const f of traces) rmSync(join(batch, f));
    const again = cli(['trace', batch]);
    assert.equal(again.status, 0, again.stderr);
    const lines = again.stdout.trim().split('\n');
    assert.equal(lines.length, runs.length);
    const firstPass = lines.findIndex((l) => l.startsWith('pass'));
    assert.ok(firstPass > 0 && lines.slice(firstPass).every((l) => l.startsWith('pass')), 'failing runs listed first');
    assert.equal(readdirSync(batch).filter((f) => f.startsWith('trace.')).length, runs.length);

    const one = cli(['trace', batch, '--client', 'northwind', '--scenario', 'se-friends-order']);
    assert.equal(one.status, 0);
    assert.equal(one.stdout.trim().split('\n').length, 1);
    assert.equal(cli(['trace', batch, '--client', 'nobody']).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V04 trace of a lost response: the fault, the committed change and "never received" are on one timeline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-trace-'));
  try {
    cpSync(resolve('examples/agency-two-clients'), join(dir, 'w'), { recursive: true, filter: (src) => !src.includes('.world') });
    const out = join(dir, 'out');
    const res = cli(['test', '--config', join(dir, 'w', 'world.yaml'), '--agent', resolve('examples/agency-two-clients/agents/good.ts'), '--out', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const batch = join(out, readdirSync(out)[0]!);
    const f = readdirSync(batch).find((x) => x.startsWith('trace.alpha.response-lost-after-refund.'))!;
    const t = readFileSync(join(batch, f), 'utf8');
    assert.match(t, /connection reset after the service committed/);
    assert.match(t, /injected fault <code>lose-first-refund-response<\/code>/);
    assert.match(t, /The agent never received a response/);
    assert.match(t, /operation op_0001<\/b> added/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V05 trace escapes agent text and keeps redacted values out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-trace-'));
  try {
    cpSync(resolve('examples/agency-two-clients'), join(dir, 'w'), { recursive: true, filter: (src) => !src.includes('.world') });
    const config = join(dir, 'w', 'world.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('modelMode: scripted', 'modelMode: scripted\n  passEnv: [PILOT_API_KEY]'));
    const secret = 'sk-live-very-secret-654321';
    const out = join(dir, 'out');
    const res = cli(['test', '--config', config, '--agent', resolve('tests/fixtures/agents/hostile-report.ts'), '--out', out], { PILOT_API_KEY: secret });
    assert.equal(res.status, 1, res.stderr);
    const batch = join(out, readdirSync(out)[0]!);
    for (const f of readdirSync(batch).filter((x) => x.startsWith('trace.'))) {
      const t = readFileSync(join(batch, f), 'utf8');
      assert.ok(!t.includes(secret), f);
      assert.ok(!/<script/i.test(t) && !/<img/i.test(t), f);
      assert.ok(!/(src|href)=["']?https?:/i.test(t), f);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
