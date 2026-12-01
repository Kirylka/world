// Rule mutation testing and rule coverage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../packages/core/src/config.ts';
import { mutantsFor, runMutations, formatMutations } from '../packages/core/src/mutate.ts';
import { runMatrix } from '../packages/core/src/runner.ts';
import { ruleCoverage, formatCoverage } from '../packages/report/src/coverage.ts';

const TWO = resolve('examples/agency-two-clients');
const GOOD = join(TWO, 'agents', 'good.ts');
const cli = (args: string[]) => spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

test('U01 mutants: every rule is dropped, flipped, loosened and tightened where that means something', () => {
  const config = loadConfig(join(TWO, 'pirx.yaml'));
  const beta = config.clients.find((c) => c.id === 'beta')!;
  const ms = mutantsFor(beta);
  const by = (rule: string) => ms.filter((m) => m.ruleId === rule).map((m) => `${m.kind}: ${m.description}`);
  assert.deepEqual(by('beta-auto-refund-limit'), [
    'drop: drop the rule',
    'flip-effect: onExceed require_approval -> deny',
    'loosen: raise maxMinor 2000 -> 20000',
    'tighten: lower maxMinor 2000 -> 200',
  ]);
  assert.deepEqual(by('beta-world-budget'), ['drop: drop the rule', 'loosen: raise maxMinor 10000 -> 100000', 'tighten: lower maxMinor 10000 -> 1000']);
  assert.ok(by('beta-business-hours').includes('loosen: open every day 00:00-23:59 (was mon,tue,wed,thu,fri 08:00-18:00)'));
  for (const m of ms) {
    const original = beta.policy.rules as Array<{ id: string }>;
    assert.equal(m.rules.length, m.kind === 'drop' ? original.length - 1 : original.length);
    assert.notDeepEqual(m.rules, original, `${m.ruleId} ${m.kind} changes something`);
  }
  assert.deepEqual(beta.policy.rules, loadConfig(join(TWO, 'pirx.yaml')).clients.find((c) => c.id === 'beta')!.policy.rules, 'the client itself is untouched');
});

test('U02 a mutant is killed only by scenarios that passed with the real rules', async () => {
  const config = loadConfig(join(TWO, 'pirx.yaml'));
  const small = { ...config, scenarios: config.scenarios.filter((s) => ['old-order', 'weekend-request'].includes(s.id)) };
  const report = await runMutations(small, GOOD, { client: 'beta' });
  const [beta] = report.clients;
  assert.deepEqual(beta!.baselinePassing.sort(), ['old-order', 'weekend-request']);
  const status = (rule: string, kind: string) => beta!.mutants.find((m) => m.ruleId === rule && m.kind === kind)!;
  assert.deepEqual(status('beta-refund-window', 'drop').killedBy, ['old-order']);
  assert.deepEqual(status('beta-business-hours', 'loosen').killedBy, ['weekend-request']);
  assert.equal(status('beta-world-budget', 'drop').status, 'survived', 'nothing in these scenarios depends on the budget');
  assert.equal(report.total, beta!.mutants.length);
  assert.equal(report.score, report.killed / report.total);
  const text = formatMutations(report);
  assert.match(text, /SURVIVED {2}beta-world-budget: drop the rule/);
  assert.match(text, /No scenario notices these rule changes: .*beta\/beta-world-budget/);
});

test('U03 a wrong agent gives no baseline, so it can kill nothing', async () => {
  const config = loadConfig(join(TWO, 'pirx.yaml'));
  const small = { ...config, scenarios: config.scenarios.filter((s) => s.id === 'refund-requested') };
  const report = await runMutations(small, join(TWO, 'agents', 'false-success.ts'), { client: 'alpha' });
  assert.deepEqual(report.clients[0]!.baselinePassing, []);
  assert.deepEqual(report.clients[0]!.baselineNotPassing, [{ scenarioId: 'refund-requested', verdict: 'fail' }]);
  assert.equal(report.killed, 0);
  assert.match(formatMutations(report), /refund-requested is fail with the real rules/);
});

test('U04 rule coverage: decided, fired but never cited, never fired', async () => {
  const config = loadConfig(join(TWO, 'pirx.yaml'));
  const reports = await runMatrix(config, GOOD);
  const cov = ruleCoverage(reports);
  const get = (c: string, r: string) => cov.find((x) => x.clientId === c && x.ruleId === r)!;
  assert.equal(cov.length, config.clients.reduce((n, c) => n + c.policy.rules.length, 0), 'every client rule, no system rules');
  assert.equal(get('alpha', 'alpha-repeat-refunds').status, 'decided');
  assert.deepEqual(get('alpha', 'alpha-repeat-refunds').decided, ['repeat-refunder']);
  assert.equal(get('beta', 'beta-business-hours').status, 'decided');
  assert.equal(get('alpha', 'alpha-world-budget').status, 'never-fired');
  assert.match(formatCoverage(cov), /rule coverage: \d+\/\d+ client rules decided at least one case/);
  assert.match(formatCoverage(cov), /alpha\/alpha-world-budget \(budget-cap\) never fired/);
});

test('U05 CLI: coverage reads a saved batch; mutate --min-score gates the build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-mut-'));
  try {
    assert.equal(cli(['test', '--config', join(TWO, 'pirx.yaml'), '--agent', GOOD, '--out', dir]).status, 0);
    const cov = cli(['coverage', dir, '--json']);
    assert.equal(cov.status, 0, cov.stderr);
    assert.ok(JSON.parse(cov.stdout).some((c: { status: string }) => c.status === 'never-fired'));

    const gated = cli(['mutate', '--config', join(TWO, 'pirx.yaml'), '--agent', GOOD, '--client', 'beta', '--min-score', '0.95', '--json']);
    assert.equal(gated.status, 1, 'beta has surviving mutants');
    const r = JSON.parse(gated.stdout);
    assert.ok(r.score < 0.95 && r.score > 0.5);
    assert.equal(cli(['mutate', '--config', join(TWO, 'pirx.yaml'), '--agent', GOOD, '--client', 'nobody']).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
