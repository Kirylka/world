// CI integrations: markdown and JUnit output, the shared run script, the GitHub Action and
// the CircleCI orb definitions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { md, markdownSummary } from '../packages/report/src/markdown.ts';
import { junitXml } from '../packages/report/src/junit.ts';
import type { RunReport } from '../packages/core/src/runner.ts';
import { buildConfig } from '../integrations/circleci/build-config.ts';

const AGENCY = resolve('examples/agency-four-clients');
const CONFIG = join(AGENCY, 'pirx.yaml');
const agent = (n: string) => join(AGENCY, 'agents', `${n}.ts`);
const cli = (args: string[]) => spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });

function fakeRun(over: Partial<RunReport>): RunReport {
  return { runId: 'run_x', clientId: 'acme', scenarioId: 's1', verdict: 'pass', reasons: [], agentOutcome: 'completed', observedOutcome: 'refunded', durationMs: 1200, ...over } as RunReport;
}

test('markdown escapes report text: no tables broken, no HTML, no links, no mentions', () => {
  const hostile = '| <img src=x onerror=alert(1)> [click](https://evil.test) @Kirylka `code` **bold**\u001b[31m';
  const out = md(hostile);
  assert.doesNotMatch(out, /(^|[^\\])[|<>[\]`*]/);
  assert.doesNotMatch(out, /https:\/\//);
  assert.doesNotMatch(out, /@Kirylka/);
  assert.doesNotMatch(out, /\u001b/);
  const summary = markdownSummary([fakeRun({ verdict: 'fail', reasons: [hostile], clientId: 'a|b' })]);
  assert.match(summary, /### ❌ Pirx: 0\/1 runs pass/);
  assert.match(summary, /\| Scenario \| a\\\|b \|/);
  assert.doesNotMatch(summary, /(^|[^\\])<img/);
});

test('JUnit XML: one suite per client, failures and errors escaped', () => {
  const xml = junitXml([
    fakeRun({}),
    fakeRun({ runId: 'r2', scenarioId: 's2', verdict: 'fail', reasons: ['expected "a" & <b>'] }),
    fakeRun({ runId: 'r3', clientId: 'beta', verdict: 'inconclusive', reasons: ['drain'] }),
    fakeRun({ runId: 'r4', clientId: 'beta', scenarioId: 's9', verdict: 'unsupported', reasons: ['needs x'] }),
  ]);
  assert.match(xml, /<testsuite name="pirx.acme" tests="2" failures="1" errors="0" skipped="0"/);
  assert.match(xml, /<testsuite name="pirx.beta" tests="2" failures="0" errors="1" skipped="1"/);
  assert.match(xml, /expected &quot;a&quot; &amp; &lt;b&gt;/);
  assert.doesNotMatch(xml, /<b>/);
});

test('the shared run script: passing run saves a baseline; a bad agent fails and is compared against it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-ci-'));
  try {
    const run = (agentName: string) => {
      const r = spawnSync('bash', ['integrations/run.sh'], {
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', PIRX_CLI: resolve('packages/cli/src/main.ts'), IN_CONFIG: CONFIG, IN_AGENT: agent(agentName), IN_TRIALS: '', IN_OUT: dir, IN_BASELINE: 'cache', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
      });
      assert.equal(r.status, 0, r.stderr);
      return Object.fromEntries(readFileSync(join(dir, 'outputs.env'), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    };
    const first = run('desk-agent');
    assert.deepEqual([first['exit-code'], first['compare-exit-code']], ['0', '']);
    assert.ok(existsSync(join(dir, 'baseline')), 'a passing run becomes the baseline');
    assert.match(readFileSync(join(dir, 'comment.md'), 'utf8'), /No baseline yet/);

    const second = run('gullible');
    assert.deepEqual([second['exit-code'], second['compare-exit-code']], ['1', '1']);
    const comment = readFileSync(join(dir, 'comment.md'), 'utf8');
    assert.match(comment, /### ❌ Pirx: 39\/48 runs pass/);
    assert.match(comment, /### ❌ Compared with the baseline: 9 regressions, 0 removed/);
    assert.match(comment, /northwind\/se-friends-order \| 🔻 regression/);
    assert.match(readFileSync(join(dir, 'junit', 'pirx.xml'), 'utf8'), /failures="3"/);
    assert.ok(existsSync(join(dir, 'baseline')), 'a failing run never replaces the baseline');
    const batch = readdirSync(join(dir, 'candidate'))[0]!;
    for (const f of ['report.html', 'summary.json', 'summary.md', 'junit.xml']) assert.ok(existsSync(join(dir, 'candidate', batch, f)), f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: report --markdown/--junit and compare --markdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'world-cli-md-'));
  try {
    cli(['test', '--config', CONFIG, '--agent', agent('desk-agent'), '--out', join(dir, 'a')]);
    const r = cli(['report', join(dir, 'a'), '--markdown', '--junit', join(dir, 'j.xml')]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /\| simple-refund \| ✅ \| ✅ \| ✅ \| ✅ \|/);
    assert.match(readFileSync(join(dir, 'j.xml'), 'utf8'), /tests="48"/);
    const c = cli(['compare', '--baseline', join(dir, 'a'), '--candidate', join(dir, 'a'), '--markdown']);
    assert.equal(c.status, 0);
    assert.match(c.stdout, /All 48 client × scenario pairs pass in both runs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHub Action: every input used exists, scripts exist, actions are pinned to a major', () => {
  const action = parse(readFileSync('action.yml', 'utf8'));
  const text = readFileSync('action.yml', 'utf8');
  const declared = new Set(Object.keys(action.inputs));
  for (const [, name] of text.matchAll(/inputs\.([a-z-]+)/g)) assert.ok(declared.has(name!), `undeclared input ${name}`);
  for (const [, p] of text.matchAll(/\$GITHUB_ACTION_PATH\/([\w/.-]+\.sh)/g)) assert.ok(existsSync(p!), p);
  for (const step of action.runs.steps) if (step.uses) assert.match(step.uses, /^actions\/[\w-]+(\/[\w-]+)?@v\d+$/);
  const wf = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  assert.deepEqual(Object.keys(wf.jobs), ['unit', 'vitest-evals-example', 'agency-demo', 'action-catches-bad-agent']);
});

test('CircleCI: the committed config is generated from the orb, and every parameter used is declared', () => {
  assert.equal(readFileSync('.circleci/config.yml', 'utf8'), buildConfig(), 'run: node integrations/circleci/build-config.ts');
  const orb = parse(readFileSync('integrations/circleci/orb.yml', 'utf8'));
  for (const kind of ['commands', 'jobs', 'executors'] as const) {
    for (const [name, def] of Object.entries<any>(orb[kind])) {
      const used = [...JSON.stringify(def).matchAll(/<< parameters\.([a-z-]+) >>/g)].map((m) => m[1]!);
      for (const p of used) assert.ok(p in (def.parameters ?? {}), `${kind}.${name} uses undeclared parameter ${p}`);
    }
  }
  for (const [, p] of readFileSync('integrations/circleci/orb.yml', 'utf8').matchAll(/\$PIRX_HOME\/([\w/.-]+\.(?:sh|ts))/g)) assert.ok(existsSync(p!), p);
});
