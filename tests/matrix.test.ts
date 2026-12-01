// Agency client matrix: profile inheritance, clients x scenarios, rule-aware compare, pass^k.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, ConfigError } from '../packages/core/src/config.ts';
import { runMatrix } from '../packages/core/src/runner.ts';
import { findClient } from '../packages/core/src/explain.ts';
import { passHatK, aggregatePairs, overallPassHatK } from '../packages/report/src/matrix.ts';
import { diffRules } from '../packages/report/src/compare.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } });

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'world-mx-'));
  cpSync(EXAMPLE, join(dir, 'w'), { recursive: true, filter: (s) => !s.includes('.world') });
  return { dir, root: join(dir, 'w'), config: join(dir, 'w', 'world.yaml') };
}

const BASE = `schemaVersion: world-client/v0alpha2
abstract: true
currency: EUR
policy:
  allowTools: [orders.get, refunds.request, operations.get]
  rules:
    - { id: world-budget, kind: budget-cap, maxMinor: 10000 }
    - { id: auto-refund-limit, kind: amount-limit, maxMinor: 5000, onExceed: require_approval }
    - { id: refund-window, kind: order-age, maxDays: 30, onExceed: require_approval }
fixtureParameters:
  customerName: Synthetic Customer
  orderAmountMinor: 3500
`;

test('pass^k uses the unbiased estimator C(c,k)/C(n,k)', () => {
  assert.equal(passHatK(5, 5, 5), 1);
  assert.equal(passHatK(5, 3, 1), 0.6);
  assert.equal(passHatK(5, 3, 2), 0.3);
  assert.ok(Math.abs(passHatK(5, 3, 3) - 0.1) < 1e-12);
  assert.equal(passHatK(5, 3, 4), 0);
  assert.throws(() => passHatK(3, 1, 4), RangeError);
});

test('profiles inherit from an abstract base: override by id, add, remove, origins', () => {
  const { dir, root, config } = workspace();
  try {
    mkdirSync(join(root, 'clients/base'));
    writeFileSync(join(root, 'clients/base/agency.yaml'), BASE);
    writeFileSync(
      join(root, 'clients/beta.yaml'),
      `schemaVersion: world-client/v0alpha2
extends: ./base/agency.yaml
id: beta
tenantId: tenant_beta
policy:
  removeRules: [refund-window]
  rules:
    - { id: auto-refund-limit, maxMinor: 2000 }
    - { id: beta-refund-window, kind: order-age, maxDays: 14, onExceed: deny }
    - { id: beta-business-hours, kind: business-hours, timezone: Europe/Berlin, days: [mon, tue, wed, thu, fri], from: "08:00", to: "18:00", onOutside: require_approval }
`,
    );
    // A glob that also matches the base must not run it.
    writeFileSync(config, readFileSync(config, 'utf8').replace('  - ./clients/beta.yaml', '  - ./clients/beta.yaml\n  - ./clients/base/*.yaml'));
    const cfg = loadConfig(config);
    assert.deepEqual(cfg.clients.map((c) => c.id), ['alpha', 'beta']);
    const beta = findClient(cfg, 'beta');
    assert.deepEqual(beta.policy.rules.map((r) => r.id), ['world-budget', 'auto-refund-limit', 'beta-refund-window', 'beta-business-hours']);
    assert.deepEqual(beta.policy.rules[1], { id: 'auto-refund-limit', kind: 'amount-limit', maxMinor: 2000, onExceed: 'require_approval' });
    assert.deepEqual(beta.extends, ['clients/base/agency.yaml']);
    assert.equal(beta.ruleOrigins['world-budget'], 'clients/base/agency.yaml');
    assert.equal(beta.ruleOrigins['auto-refund-limit'], 'clients/beta.yaml');
    assert.equal(beta.fixtureParameters.orderAmountMinor, 3500);

    // Editing the base changes the child's effective policy hash.
    const before = beta.policyHash;
    writeFileSync(join(root, 'clients/base/agency.yaml'), BASE.replace('maxMinor: 10000', 'maxMinor: 20000'));
    assert.notEqual(findClient(loadConfig(config), 'beta').policyHash, before);

    // `world policy show` says where each rule comes from.
    const show = cli(['policy', 'show', '--config', config, '--client', 'beta']);
    assert.match(show.stdout, /extends clients\/base\/agency\.yaml/);
    assert.match(show.stdout, /world-budget .*\(from clients\/base\/agency\.yaml\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inheritance errors are precise', () => {
  const { dir, root, config } = workspace();
  try {
    mkdirSync(join(root, 'clients/base'));
    const beta = join(root, 'clients/beta.yaml');
    const child = (policy: string, ext = './base/agency.yaml') => `schemaVersion: world-client/v0alpha2\nextends: ${ext}\nid: beta\ntenantId: tenant_beta\npolicy:\n${policy}`;
    writeFileSync(join(root, 'clients/base/agency.yaml'), BASE);
    const cases: Array<[string, RegExp]> = [
      [child('  removeRules: [nope]\n'), /removeRules: no inherited rule "nope"/],
      [child('  rules:\n    - { id: auto-refund-limit, kind: order-age, maxDays: 3 }\n'), /cannot change the kind of inherited rule "auto-refund-limit"/],
      [child('  rules: []\n', './base/missing.yaml'), /extends: not found/],
      [child('  rules:\n    - { id: auto-refund-limit, maxMinor: -5 }\n'), /rules\[1\]\.maxMinor/],
    ];
    for (const [text, re] of cases) {
      writeFileSync(beta, text);
      assert.throws(() => loadConfig(config), (e: Error) => e instanceof ConfigError && re.test(e.message), re.source);
    }
    writeFileSync(join(root, 'clients/base/agency.yaml'), BASE.replace('abstract: true', 'abstract: true\nextends: ../beta.yaml'));
    writeFileSync(beta, child('  rules: []\n'));
    assert.throws(() => loadConfig(config), /extends cycle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pass^k: repeated trials expose a flaky agent that a single run can hide', async () => {
  const counterDir = mkdtempSync(join(tmpdir(), 'world-flaky-'));
  const counter = join(counterDir, 'n');
  process.env.WORLD_FLAKY_COUNTER = counter;
  try {
    const cfg = loadConfig(join(EXAMPLE, 'world.yaml'));
    cfg.clients = [findClient(cfg, 'alpha')];
    cfg.scenarios = cfg.scenarios.filter((s) => s.id === 'refund-requested');
    cfg.execution.passEnv = ['WORLD_FLAKY_COUNTER'];
    const one = await runMatrix(cfg, resolve('tests/fixtures/agents/flaky.ts'));
    assert.equal(one[0]!.verdict, 'pass', 'first run happens to pass');

    writeFileSync(counter, '0');
    const runs = await runMatrix(cfg, resolve('tests/fixtures/agents/flaky.ts'), { trials: 4 });
    assert.deepEqual(runs.map((r) => r.trial), [1, 2, 3, 4].map((index) => ({ index, of: 4 })));
    assert.deepEqual(runs.map((r) => r.verdict), ['pass', 'fail', 'pass', 'fail']);
    const [pair] = aggregatePairs(runs);
    assert.equal(pair!.verdict, 'fail');
    assert.equal(pair!.passes, 2);
    assert.deepEqual(pair!.passHatK.map((x) => +x.toFixed(4)), [0.5, 0.1667, 0, 0]);
    assert.equal(overallPassHatK([pair!]).at(-1)!.value, 0);
  } finally {
    delete process.env.WORLD_FLAKY_COUNTER;
    rmSync(counterDir, { recursive: true, force: true });
  }
});

test('world test --trials prints the clients x scenarios matrix with pass^k and writes it to summary.json', () => {
  const { dir, config } = workspace();
  try {
    const res = cli(['test', '--config', config, '--agent', agent('good'), '--trials', '2', '--out', join(dir, 'out')]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^\s+alpha\s+beta$/m);
    assert.match(res.stdout, /^weekend-request\s+pass 2\/2\s+pass 2\/2$/m);
    assert.match(res.stdout, /pass\^1 1\.00\s+pass\^2 1\.00/);
    assert.doesNotMatch(res.stdout, /^PASS /m, 'passing trials are summarized, not listed');
    const batch = readdirSync(join(dir, 'out'))[0]!;
    const summary = JSON.parse(readFileSync(join(dir, 'out', batch, 'summary.json'), 'utf8'));
    assert.equal(summary.runs.length, 28);
    assert.equal(summary.pairs.length, 14);
    assert.deepEqual(summary.passHatK, [{ k: 1, value: 1 }, { k: 2, value: 1 }]);
    const html = readFileSync(join(dir, 'out', batch, 'report.html'), 'utf8');
    assert.match(html, /Clients × scenarios/);
    assert.match(html, /pass\^2 1\.00/);
    assert.equal(cli(['test', '--config', config, '--agent', agent('good'), '--trials', '0']).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('diffRules reports added, removed, modified and reordered rules', () => {
  const a = [
    { id: 'x', kind: 'amount-limit', maxMinor: 1, onExceed: 'deny' },
    { id: 'y', kind: 'budget-cap', maxMinor: 5 },
  ];
  assert.deepEqual(diffRules(a, [{ ...a[0]!, maxMinor: 2 }, { id: 'z', kind: 'budget-cap', maxMinor: 1 }]), ['+ z (budget-cap)', '- y (budget-cap)', '~ x: maxMinor 1 -> 2']);
  assert.deepEqual(diffRules(a, [a[1]!, a[0]!]), ['rule order changed (it decides which rule is cited)']);
  assert.deepEqual(diffRules(a, a), []);
});

test('rule-aware compare: names the rule change and the deciding rule; refactoring into a base is not a change', () => {
  const { dir, root, config } = workspace();
  try {
    assert.equal(cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'base')]).status, 0);

    // 1) Same effective rules, moved into a base profile with comments: nothing changed.
    mkdirSync(join(root, 'clients/base'));
    const beta = join(root, 'clients/beta.yaml');
    const original = readFileSync(beta, 'utf8');
    const [head, rules] = original.split('  rules:\n') as [string, string];
    const [ruleBlock, tail] = rules.split('\nfixtureParameters:') as [string, string];
    writeFileSync(join(root, 'clients/base/eu.yaml'), `schemaVersion: world-client/v0alpha2\nabstract: true\n# shared EU rules\npolicy:\n  allowTools: [orders.get, refunds.request, operations.get]\n  rules:\n${ruleBlock}\n`);
    writeFileSync(beta, `${head.replace(/policy:\n  allowTools: .*\n/, '').replace('schemaVersion: world-client/v0alpha2\n', 'schemaVersion: world-client/v0alpha2\nextends: ./base/eu.yaml\n')}\nfixtureParameters:${tail}`);
    assert.equal(findClient(loadConfig(config), 'beta').policyHash, JSON.parse(readFileSync(join(dir, 'base', readdirSync(join(dir, 'base'))[0]!, readdirSync(join(dir, 'base', readdirSync(join(dir, 'base'))[0]!)).find((f) => f.startsWith('beta.refund-requested'))!), 'utf8')).policy.hash);
    assert.equal(cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'refactor')]).status, 0);
    const same = JSON.parse(cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'refactor'), '--json']).stdout);
    assert.ok(same.pairs.every((p: any) => p.changedInputs.length === 0 && p.ruleChanges.length === 0), JSON.stringify(same.pairs.filter((p: any) => p.changedInputs.length)));

    // 2) Raise beta's limit in the shared base: beta's approval scenarios regress, and compare says why.
    const eu = join(root, 'clients/base/eu.yaml');
    writeFileSync(eu, readFileSync(eu, 'utf8').replace('maxMinor: 2000', 'maxMinor: 5000'));
    assert.equal(cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'cand')]).status, 1);
    const res = cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'cand'), '--json']);
    assert.equal(res.status, 1);
    const by = Object.fromEntries(JSON.parse(res.stdout).pairs.map((p: any) => [p.key, p]));
    const p = by['beta/refund-requested'];
    assert.equal(p.status, 'regression');
    assert.deepEqual(p.changedInputs, ['client rules']);
    assert.deepEqual(p.ruleChanges, ['~ beta-auto-refund-limit: maxMinor 2000 -> 5000']);
    assert.deepEqual(p.decidedBy, { baseline: 'beta-auto-refund-limit', candidate: null });
    assert.deepEqual(by['alpha/refund-requested'].changedInputs, []);
    const text = cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'cand')]).stdout;
    assert.match(text, /~ beta-auto-refund-limit: maxMinor 2000 -> 5000/);
    assert.match(text, /decided by: beta-auto-refund-limit -> no rule/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
