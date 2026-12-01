// Flakiness as a first-class result: stable pass / stable fail / flaky, infra-only retries,
// and knownFailing entries with an owner and an expiry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, ConfigError } from '../packages/core/src/config.ts';
import { findClient } from '../packages/core/src/explain.ts';
import { runMatrix, exitCodeFor, withInfraRetries, type RunReport, type Verdict } from '../packages/core/src/runner.ts';
import { judgeCell, stabilityOf } from '../packages/core/src/stability.ts';
import { aggregatePairs, formatMatrix } from '../packages/report/src/matrix.ts';
import { junitXml } from '../packages/report/src/junit.ts';
import { markdownSummary } from '../packages/report/src/markdown.ts';

const TWO = resolve('examples/agency-two-clients');
const cell = (verdicts: Verdict[], knownFailing?: RunReport['knownFailing']) =>
  verdicts.map((verdict) => ({ verdict, clientId: 'acme', scenarioId: 's', ...(knownFailing ? { knownFailing } : {}) }));
const entry = (expired = false) => ({ owner: 'kiryl', expires: '2027-01-31', reason: 'refund API bug', expired });

test('F01 stability and outcome of a cell', () => {
  assert.equal(stabilityOf(['pass', 'pass']), 'stable-pass');
  assert.equal(stabilityOf(['fail', 'fail']), 'stable-fail');
  assert.equal(stabilityOf(['pass', 'fail', 'pass']), 'flaky');
  assert.equal(stabilityOf(['pass', 'error']), 'no-signal', 'an error says nothing either way');
  assert.equal(stabilityOf(['fail', 'error']), 'stable-fail');

  assert.equal(judgeCell(cell(['pass', 'fail'])).outcome, 'flaky');
  assert.equal(judgeCell(cell(['fail', 'fail'])).outcome, 'fail');
  assert.equal(judgeCell(cell(['pass', 'error'])).outcome, 'error');

  // A current entry: failures and flakiness don't fail the build; passing does, with an alert.
  assert.equal(judgeCell(cell(['fail', 'fail'], entry())).outcome, 'known-failing');
  assert.equal(judgeCell(cell(['fail', 'pass'], entry())).outcome, 'known-failing');
  const fixed = judgeCell(cell(['pass', 'pass'], entry()));
  assert.equal(fixed.outcome, 'now-passing');
  assert.match(fixed.alerts[0]!, /acme\/s now passes: remove its knownFailing entry \(owner kiryl\)/);
  assert.equal(judgeCell(cell(['fail', 'error'], entry())).outcome, 'error', 'a known bug does not excuse broken infrastructure');

  // An expired entry no longer counts, and says so.
  const expired = judgeCell(cell(['fail'], entry(true)));
  assert.equal(expired.outcome, 'fail');
  assert.match(expired.alerts[0]!, /expired on 2027-01-31; its failures count again/);
  assert.match(judgeCell(cell(['pass'], entry(true))).alerts[0]!, /the cell passes, so remove the entry/);

  let n = 0;
  const other = (v: Verdict) => ({ verdict: v, clientId: 'b', scenarioId: `x${++n}` });
  assert.equal(exitCodeFor([...cell(['fail', 'fail'], entry()), other('pass')]), 0);
  assert.equal(exitCodeFor([...cell(['pass'], entry()), other('pass')]), 1);
  assert.equal(exitCodeFor([...cell(['fail'], entry(true)), other('pass')]), 1);
  assert.equal(exitCodeFor([...cell(['pass', 'fail']), other('pass')]), 1);
});

test('F02 only infrastructure trouble is retried, never a failure', async () => {
  const fake = (verdicts: Verdict[]) => {
    let i = 0;
    const calls = () => i;
    const run = async () => ({ runId: `run_${i}`, verdict: verdicts[i++]!, reasons: [`reason ${i}`] }) as unknown as RunReport;
    return { run, calls };
  };
  const a = fake(['error', 'inconclusive', 'pass']);
  const ra = await withInfraRetries(a.run, 2);
  assert.equal(ra.verdict, 'pass');
  assert.deepEqual(ra.infraRetries, [{ runId: 'run_0', verdict: 'error', reason: 'reason 1' }, { runId: 'run_1', verdict: 'inconclusive', reason: 'reason 2' }]);

  const b = fake(['fail', 'pass']);
  const rb = await withInfraRetries(b.run, 2);
  assert.equal(rb.verdict, 'fail');
  assert.equal(b.calls(), 1, 'a failure is a result, not retried');
  assert.equal(rb.infraRetries, undefined);

  const c = fake(['error', 'error', 'error', 'pass']);
  const rc = await withInfraRetries(c.run, 2);
  assert.equal(rc.verdict, 'error', 'gives up after the configured retries');
  assert.equal(c.calls(), 3);
  assert.equal((await withInfraRetries(fake(['error', 'pass']).run, 0)).verdict, 'error');
});

test('F03 a flaky agent is reported as flaky, run exactly once per trial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-flaky-'));
  const counter = join(dir, 'n');
  process.env.PIRX_FLAKY_COUNTER = counter;
  try {
    const cfg = loadConfig(join(TWO, 'pirx.yaml'));
    cfg.clients = [findClient(cfg, 'alpha')];
    cfg.scenarios = cfg.scenarios.filter((s) => s.id === 'refund-requested');
    cfg.execution.passEnv = ['PIRX_FLAKY_COUNTER'];
    const runs = await runMatrix(cfg, resolve('tests/fixtures/agents/flaky.ts'), { trials: 4 });
    assert.equal(readFileSync(counter, 'utf8'), '4', 'no retries of the failing trials');
    const [pair] = aggregatePairs(runs);
    assert.deepEqual([pair!.stability, pair!.outcome], ['flaky', 'flaky']);
    assert.equal(exitCodeFor(runs), 1);
    const text = formatMatrix([pair!]);
    assert.match(text, /FLAKY 2\/4/);
    assert.match(text, /cells: 0 stable pass, 0 stable fail, 1 flaky/);
    assert.match(markdownSummary(runs), /🎲 flaky 2\/4/);
  } finally {
    delete process.env.PIRX_FLAKY_COUNTER;
    rmSync(dir, { recursive: true, force: true });
  }
});

function project(knownFailing: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-known-'));
  cpSync(TWO, join(dir, 'w'), { recursive: true, filter: (src) => !src.includes('.pirx') && !src.includes('.world') });
  const config = join(dir, 'w', 'pirx.yaml');
  writeFileSync(config, readFileSync(config, 'utf8') + '\n' + knownFailing);
  return { dir, config };
}
const cli = (args: string[]) => spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

test('F04 knownFailing: a known bug passes the build, a fixed one fails it until the entry goes', () => {
  // no-retry fails exactly these three cells: mark them known.
  const known = `knownFailing:
  - client: alpha
    scenario: response-lost-after-refund
    owner: kiryl
    expires: "2099-12-31"
    reason: agent does not retry after a lost response
    link: https://example.test/issues/1
  - { client: alpha, scenario: failure-before-refund, owner: kiryl, expires: "2099-12-31", reason: no retry }
  - { client: beta, scenario: failure-before-refund, owner: kiryl, expires: "2099-12-31", reason: no retry }
`;
  const { dir, config } = project(known);
  try {
    const bad = cli(['test', '--config', config, '--agent', join(TWO, 'agents', 'no-retry.ts'), '--out', join(dir, 'bad')]);
    assert.equal(bad.status, 0, bad.stdout);
    assert.match(bad.stdout, /known-fail/);
    assert.match(bad.stdout, /known failing \(not failing the build\): .*alpha\/response-lost-after-refund \(owner kiryl, until 2099-12-31\)/);
    const batch = join(dir, 'bad', readdirSync(join(dir, 'bad'))[0]!);
    const junit = readFileSync(join(batch, 'junit.xml'), 'utf8');
    assert.match(junit, /<skipped message="known failing \(owner kiryl, until 2099-12-31\): agent does not retry after a lost response"\/>/);

    const good = cli(['test', '--config', config, '--agent', join(TWO, 'agents', 'good.ts'), '--out', join(dir, 'good')]);
    assert.equal(good.status, 1, 'the cell passes now: the stale entry fails the build');
    assert.match(good.stdout, /NOW-PASSES/);
    assert.match(good.stdout, /alpha\/response-lost-after-refund now passes: remove its knownFailing entry \(owner kiryl\)/);

    writeFileSync(config, readFileSync(config, 'utf8').replace('"2099-12-31"', '"2020-01-01"'));
    const expired = cli(['test', '--config', config, '--agent', join(TWO, 'agents', 'no-retry.ts'), '--out', join(dir, 'exp')]);
    assert.equal(expired.status, 1, 'an expired entry no longer hides the failure');
    assert.match(expired.stdout, /expired on 2020-01-01/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F05 knownFailing entries are validated: real cell, an owner, an expiry', () => {
  const bad = (yaml: string, msg: RegExp) => {
    const { dir, config } = project(yaml);
    try {
      assert.throws(() => loadConfig(config), (e: Error) => e instanceof ConfigError && msg.test(e.message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = (over: Record<string, string>) =>
    'knownFailing:\n  - ' + Object.entries({ client: 'alpha', scenario: 'refund-requested', owner: 'kiryl', expires: '"2099-01-01"', reason: 'x', ...over }).filter(([, v]) => v !== '').map(([k, v]) => `${k}: ${v}`).join('\n    ');
  bad(base({ client: 'gamma' }), /knownFailing\[0\]\.client: no client "gamma"/);
  bad(base({ scenario: 'nope' }), /no scenario "nope"/);
  bad(base({ owner: '' }), /knownFailing\[0\]\.owner/);
  bad(base({ expires: '' }), /expires: expected a date YYYY-MM-DD \(known failures must expire\)/);
  bad(base({ expires: 'soon' }), /expires: expected a date/);
  bad(base({}) + '\n  - client: alpha\n    scenario: refund-requested\n    owner: k\n    expires: "2099-01-01"\n    reason: y', /listed twice/);
  assert.ok(!existsSync(join(TWO, '.pirx', 'known')));
});
