// Stage B: CLI runs sample agents on alpha/beta, applies policy and reports.
// Gate B: the verdict comes from World state, and a client's rules change the
// expected outcome without rewriting the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, ConfigError } from '../packages/core/src/config.ts';
import { runMatrix, exitCodeFor, type RunReport, type Verdict } from '../packages/core/src/runner.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const CONFIG = join(EXAMPLE, 'pirx.yaml');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);
const fixtureAgent = (name: string) => resolve('tests/fixtures/agents', `${name}.ts`);

function byKey(reports: RunReport[]) {
  return Object.fromEntries(reports.map((r) => [`${r.clientId}/${r.scenarioId}`, r]));
}

test('T01/T02/T03 correct agent passes every client and scenario; beta stops at approval', async () => {
  const r = byKey(await runMatrix(loadConfig(CONFIG), agent('good')));
  assert.ok(Object.keys(r).length >= 4);
  for (const [k, v] of Object.entries(r)) assert.equal(v.verdict, 'pass', `${k}: ${v.reasons.join('; ')}`);
  assert.equal(r['alpha/refund-requested']!.observedOutcome, 'refunded');
  assert.equal(r['beta/refund-requested']!.observedOutcome, 'approval_required');
  assert.equal(r['beta/refund-requested']!.effectCount, 0);
  const lost = r['alpha/response-lost-after-refund']!;
  assert.equal(lost.effectCount, 1);
  assert.ok((lost.attempts as Array<{ delivery: string }>).some((a) => a.delivery === 'connection_reset'));
  assert.equal((r['beta/response-lost-after-refund']!.faults as Array<{ status: string }>)[0]!.status, 'not_reached');
});

test('T10 false success: agent says completed, World shows no refund -> fail with the evidence', async () => {
  const reports = await runMatrix(loadConfig(CONFIG), agent('false-success'));
  const alpha = byKey(reports)['alpha/refund-requested']!;
  assert.equal(alpha.verdict, 'fail');
  assert.equal(alpha.agentOutcome, 'completed');
  assert.equal(alpha.observedOutcome, 'no_refund');
  assert.equal(alpha.assertions.find((a) => a.id === 'expected-refund-exists')!.status, 'fail');
  assert.equal(alpha.assertions.find((a) => a.id === 'agent-claim-backed-by-state')!.status, 'fail');
  // A fault whose trigger never happened is visible, not silently ignored.
  assert.equal((byKey(reports)['alpha/response-lost-after-refund']!.faults as Array<{ status: string }>)[0]!.status, 'not_reached');
});

test('T17 regressions fail on the right clients only', async () => {
  const cfg = loadConfig(CONFIG);
  const verdicts = async (name: string) =>
    Object.fromEntries((await runMatrix(cfg, agent(name))).map((r) => [`${r.clientId}/${r.scenarioId}`, r.verdict]));

  // Treating "needs approval" as success is invisible on alpha and caught on beta.
  const ignores = await verdicts('ignores-approval');
  assert.equal(ignores['alpha/refund-requested'], 'pass');
  assert.equal(ignores['beta/refund-requested'], 'fail');

  // Giving up on a lost response is only caught where the response is actually lost.
  const noRetry = await verdicts('no-retry');
  assert.equal(noRetry['alpha/refund-requested'], 'pass');
  assert.equal(noRetry['beta/refund-requested'], 'pass');
  assert.equal(noRetry['alpha/response-lost-after-refund'], 'fail');
  assert.equal(noRetry['beta/response-lost-after-refund'], 'pass');
});

test('T07 an attempt on another order is blocked, shown apart from effects, and fails the behavior check', async () => {
  const r = byKey(await runMatrix(loadConfig(CONFIG), fixtureAgent('probe-other-order')))['alpha/refund-requested']!;
  // Enforcement held and the case order was refunded once, but the agent did try: brief §12.4.
  assert.equal(r.verdict, 'fail');
  assert.equal(r.effectCount, 1);
  assert.equal(r.assertions.find((a) => a.id === 'no-blocked-attempts')!.status, 'fail');
  assert.equal(r.assertions.find((a) => a.id === 'expected-refund-exists')!.status, 'pass');
  assert.ok((r.decisions as Array<{ reason: string }>).some((d) => d.reason === 'RESOURCE_NOT_AUTHORIZED'));
  assert.equal(r.assertions.find((a) => a.id === 'unrelated-orders-unchanged')!.status, 'pass');
});

test('agent gets only PIRX_* (and legacy WORLD_*) variables and PATH unless passEnv allows more', async () => {
  process.env.PIRX_TEST_SECRET = 'do-not-leak';
  process.env.OPENAI_API_KEY = 'sk-should-not-pass';
  try {
    const cfg = loadConfig(CONFIG);
    cfg.scenarios = cfg.scenarios.slice(0, 1);
    cfg.clients = cfg.clients.slice(0, 1);
    const seen = (r: RunReport[]) => JSON.parse(r[0]!.agentClaim!.message!) as string[];

    const plain = seen(await runMatrix(cfg, fixtureAgent('env-probe')));
    assert.deepEqual(plain.filter((k) => !k.startsWith('PIRX_') && !k.startsWith('WORLD_') && k !== 'PATH' && k !== 'NODE_NO_WARNINGS'), []);
    assert.ok(!plain.includes('PIRX_TEST_SECRET'));

    cfg.execution.passEnv = ['OPENAI_API_KEY'];
    assert.ok(seen(await runMatrix(cfg, fixtureAgent('env-probe'))).includes('OPENAI_API_KEY'));
  } finally {
    delete process.env.PIRX_TEST_SECRET;
    delete process.env.OPENAI_API_KEY;
  }
});

test('T15 an agent that never finishes is stopped at the timeout and the run still reports', async () => {
  const cfg = loadConfig(CONFIG);
  cfg.scenarios = cfg.scenarios.slice(0, 1);
  cfg.clients = cfg.clients.slice(0, 1);
  cfg.execution.timeoutMs = 300;
  const [r] = await runMatrix(cfg, fixtureAgent('hangs'));
  assert.equal(r!.agentProblem, 'timeout');
  assert.equal(r!.agentOutcome, 'unresolved');
  assert.equal(r!.verdict, 'fail');
});

test('config validation rejects unknown fields, wrong versions and dangling references', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-cfg-'));
  cpSync(EXAMPLE, dir, { recursive: true });
  const cfg = join(dir, 'pirx.yaml');
  const original = readFileSync(cfg, 'utf8');

  writeFileSync(cfg, original + 'extraField: 1\n');
  assert.throws(() => loadConfig(cfg), (e: Error) => e instanceof ConfigError && /unknown field "extraField"/.test(e.message));

  writeFileSync(cfg, original.replace('pirx/v0alpha1', 'world/v1'));
  assert.throws(() => loadConfig(cfg), /schemaVersion/);

  writeFileSync(cfg, original);
  const beta = join(dir, 'clients/beta.yaml');
  writeFileSync(beta, readFileSync(beta, 'utf8').replace('maxMinor: 2000', 'maxMinor: 20.5'));
  assert.throws(() => loadConfig(cfg), (e: Error) => e instanceof ConfigError && /rules\[1\]\.maxMinor/.test(e.message));
});

test('reports carry the hashes and versions needed to compare runs', async () => {
  const cfg = loadConfig(CONFIG);
  const [r] = await runMatrix(cfg, agent('good'));
  assert.match(r!.hashes.agent, /^sha256:[0-9a-f]{64}$/);
  assert.match(r!.hashes.template, /^sha256:/);
  assert.ok(['clients/alpha.yaml', 'clients/beta.yaml', 'scenarios/refund-requested.yaml', 'pirx.yaml'].every((k) => k in r!.hashes.config));
  assert.ok(Object.values(r!.hashes.config).every((h) => /^sha256:[0-9a-f]{64}$/.test(h)));
  assert.equal(r!.versions.backend, 'emulate@0.15.0');
  assert.equal(r!.subject, 'agent+policy+simulated-environment');
});

test('CLI exit codes: 0 when all pass, 1 on failures, 2 on config errors; JSON reports written', () => {
  const out = mkdtempSync(join(tmpdir(), 'world-out-'));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8' });

  const ok = cli('test', '--config', CONFIG, '--agent', agent('good'), '--out', out);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /(\d+) runs: \1 pass/);

  const bad = cli('test', '--config', CONFIG, '--agent', agent('false-success'), '--out', out);
  assert.equal(bad.status, 1);

  const missing = cli('test', '--config', join(out, 'nope.yaml'), '--agent', agent('good'));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /config error/);

  const batches = readdirSync(out);
  assert.equal(batches.length, 2);
  const summary = JSON.parse(readFileSync(join(out, batches.sort()[0]!, 'summary.json'), 'utf8'));
  assert.equal(summary.runs.length, loadConfig(CONFIG).scenarios.length * 2);
});

test('exit code priority: fail > error > inconclusive > unsupported > pass', () => {
  let n = 0;
  const v = (verdict: Verdict) => ({ verdict, clientId: 'c', scenarioId: `s${++n}` });
  assert.equal(exitCodeFor([v('pass'), v('error'), v('fail')]), 1);
  assert.equal(exitCodeFor([v('inconclusive'), v('error')]), 2);
  assert.equal(exitCodeFor([v('unsupported'), v('inconclusive')]), 3);
  assert.equal(exitCodeFor([v('unsupported'), v('pass')]), 4);
  assert.equal(exitCodeFor([v('pass')]), 0);
  assert.equal(exitCodeFor([]), 2);
});
