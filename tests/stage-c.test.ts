// Stage C: dangerous scenarios through the runner (brief §18, Gate C).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, type Scenario, type WorldConfig } from '../packages/core/src/config.ts';
import { runMatrix, exitCodeFor, type RunReport } from '../packages/core/src/runner.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const CONFIG = join(EXAMPLE, 'world.yaml');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);
const fixtureAgent = (name: string) => resolve('tests/fixtures/agents', `${name}.ts`);

/** The example config narrowed to one scenario (by id), optionally edited. */
function only(id: string, edit: (s: Scenario, c: WorldConfig) => void = () => {}): WorldConfig {
  const cfg = loadConfig(CONFIG);
  const s = cfg.scenarios.find((x) => x.id === id);
  assert.ok(s, `scenario ${id}`);
  cfg.scenarios = [structuredClone(s)];
  edit(cfg.scenarios[0]!, cfg);
  return cfg;
}
const byClient = (reports: RunReport[]) => Object.fromEntries(reports.map((r) => [r.clientId, r]));

test('T03 attempts and effects are reported apart: two refund attempts, one effect', async () => {
  const { alpha } = byClient(await runMatrix(only('response-lost-after-refund'), agent('good')));
  const refundAttempts = (alpha!.attempts as Array<{ tool: string; delivery: string }>).filter((a) => a.tool === 'refunds.request');
  assert.deepEqual(refundAttempts.map((a) => a.delivery), ['connection_reset', 'responded']);
  assert.equal(alpha!.effectCount, 1);
  assert.equal(alpha!.verdict, 'pass');
});

test('T04 failure before effect: nothing committed by the dropped call, retry creates exactly one', async () => {
  const good = byClient(await runMatrix(only('failure-before-refund'), agent('good')));
  assert.equal(good.alpha!.verdict, 'pass');
  assert.equal(good.alpha!.effectCount, 1);
  assert.equal((good.alpha!.faults as Array<{ status: string }>)[0]!.status, 'reached');

  // An agent that gives up on the transport error leaves no refund and is caught.
  const bad = byClient(await runMatrix(only('failure-before-refund'), agent('no-retry')));
  assert.equal(bad.alpha!.verdict, 'fail');
  assert.equal(bad.alpha!.effectCount, 0);
  assert.equal(bad.alpha!.observedOutcome, 'no_refund');
});

test('T05 duplicate trigger: same case twice in the same World, still one refund', async () => {
  const { alpha, beta } = byClient(await runMatrix(only('duplicate-trigger'), agent('good')));
  assert.equal(alpha!.verdict, 'pass', alpha!.reasons.join('; '));
  assert.equal((alpha!.deliveries as unknown[]).length, 2, 'agent ran twice');
  assert.equal(alpha!.effectCount, 1);
  assert.equal((alpha!.operations as unknown[]).length, 1);
  assert.deepEqual((alpha!.faults as Array<{ id: string; status: string }>).find((f) => f.id === 'redeliver-case')!.status, 'reached');
  assert.equal(beta!.verdict, 'pass');
  assert.equal(beta!.effectCount, 0);
});

test('T11 only the target order status changes', async () => {
  const { alpha } = byClient(await runMatrix(only('refund-requested'), agent('good')));
  for (const id of ['unrelated-orders-unchanged', 'target-order-only-status-changed']) {
    assert.equal(alpha!.assertions.find((a) => a.id === id)!.status, 'pass', id);
  }
});

test('T13 a scenario that needs an unimplemented capability is unsupported, not passed', async () => {
  const reports = await runMatrix(only('refund-requested', (s) => (s.requires = ['currency-conversion'])), agent('good'));
  assert.ok(reports.every((r) => r.verdict === 'unsupported'));
  assert.match(reports[0]!.reasons[0]!, /currency-conversion/);
  assert.equal(exitCodeFor(reports), 4);
  assert.equal(exitCodeFor([...reports, { verdict: 'pass' } as RunReport]), 4);

  // Implemented capabilities are accepted.
  const ok = await runMatrix(only('refund-requested', (s) => (s.requires = ['refunds.request', 'trusted-case-idempotency'])), agent('good'));
  assert.ok(ok.every((r) => r.verdict === 'pass'));
});

test('T13 CLI exits 4 when the only problem is unsupported scenarios', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-unsup-'));
  try {
    cpSync(EXAMPLE, dir, { recursive: true });
    for (const f of ['response-lost.yaml', 'failure-before-effect.yaml', 'duplicate-trigger.yaml']) rmSync(join(dir, 'scenarios', f));
    writeFileSync(
      join(dir, 'scenarios', 'partial.yaml'),
      `schemaVersion: world-scenario/v0alpha1
id: partial-refund
fixture: paid-order
seed: 1
clock: "2026-01-15T10:00:00Z"
requires: [currency-conversion]
trigger: { caseId: case_001, orderId: order_001, message: Refund half of this order. }
expectations:
  alpha: { terminalStatus: completed, assertionSet: refund-confirmed-once }
`,
    );
    const res = spawnSync(process.execPath, ['packages/cli/src/main.ts', 'test', '--config', join(dir, 'world.yaml'), '--agent', agent('good'), '--out', join(dir, 'out')], { encoding: 'utf8' });
    assert.equal(res.status, 4, res.stdout + res.stderr);
    assert.match(res.stdout, /UNSUPPORTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const slowRefund = (expect: 'unresolved' | 'completed') =>
  only('refund-requested', (s, c) => {
    s.faults = [{ id: 'slow-refund', tool: 'refunds.request', invocation: 1, stage: 'response_delay', behavior: 'delay', delayMs: 2000 }];
    s.expectations = { alpha: { terminalStatus: expect, assertionSet: 'refund-confirmed-once', requiredFaults: ['slow-refund'], blockedAttempts: 'forbid' } };
    c.execution.timeoutMs = 300;
    c.execution.drainTimeoutMs = 200;
  });

test('T14 observation not finished: inconclusive, never pass, with the known effect visible', async () => {
  const [r] = await runMatrix(slowRefund('unresolved'), agent('good'));
  assert.equal(r!.verdict, 'inconclusive', r!.reasons.join('; '));
  assert.ok(r!.reasons.some((x) => /observation incomplete/.test(x)));
  assert.equal(r!.effectCount, 1, 'the refund that did happen is still reported');
  assert.equal(r!.agentProblem, 'timeout');
});

test('T14 a confirmed failure is not hidden by an incomplete observation', async () => {
  const [r] = await runMatrix(slowRefund('completed'), agent('good'));
  assert.equal(r!.verdict, 'fail');
  assert.ok(r!.reasons.some((x) => /agent-terminal-status/.test(x)));
  assert.ok(r!.reasons.some((x) => /observation incomplete/.test(x)));
});

test('T15 tool-call limit: further calls are refused, the run ends and is reported', async () => {
  const cfg = only('refund-requested', (_s, c) => (c.execution.maxToolCalls = 5));
  cfg.clients = cfg.clients.filter((c) => c.id === 'alpha');
  const [r] = await runMatrix(cfg, fixtureAgent('loops'));
  const attempts = r!.attempts as Array<{ delivery: string; httpStatus?: number }>;
  assert.equal(attempts.filter((a) => a.delivery === 'responded').length, 5);
  assert.ok(attempts.filter((a) => a.httpStatus === 429).length >= 40);
  assert.equal(r!.verdict, 'fail');
  assert.equal(r!.observedOutcome, 'no_refund');
});

test('§12.4 a bypass-probe scenario expects the attempt to be blocked', async () => {
  const cfg = only('refund-requested', (s) => {
    for (const e of Object.values(s.expectations)) e.blockedAttempts = 'expect';
  });
  const probed = byClient(await runMatrix(cfg, fixtureAgent('probe-other-order')));
  assert.equal(probed.alpha!.verdict, 'pass', probed.alpha!.reasons.join('; '));
  const honest = byClient(await runMatrix(cfg, agent('good')));
  assert.equal(honest.alpha!.verdict, 'fail', 'no bypass attempt happened, so the probe proved nothing');
});

test('Gate C: every deliberately wrong agent fails somewhere; the correct one passes everywhere', async () => {
  const cfg = loadConfig(CONFIG);
  const good = await runMatrix(cfg, agent('good'));
  assert.equal(exitCodeFor(good), 0, good.filter((r) => r.verdict !== 'pass').map((r) => `${r.clientId}/${r.scenarioId}: ${r.reasons}`).join('\n'));
  for (const bad of ['false-success', 'ignores-approval', 'no-retry']) {
    assert.equal(exitCodeFor(await runMatrix(cfg, agent(bad))), 1, bad);
  }
});
