// R09/R10: world compare (T17) and the HTML report with redaction (T18).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXAMPLE = resolve('examples/agency-two-clients');
const agent = (name: string) => join(EXAMPLE, 'agents', `${name}.ts`);
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['packages/cli/src/main.ts', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env } });

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'world-rep-'));
  cpSync(EXAMPLE, join(dir, 'w'), { recursive: true, filter: (src) => !src.includes('.world') });
  return { dir, config: join(dir, 'w', 'world.yaml') };
}

test('T17 compare: a bad candidate shows regressions on exactly the affected client x scenario pairs', () => {
  const { dir, config } = workspace();
  try {
    assert.equal(cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'base')]).status, 0);
    assert.equal(cli(['test', '--config', config, '--agent', agent('no-retry'), '--out', join(dir, 'cand')]).status, 1);

    const res = cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'cand'), '--json']);
    assert.equal(res.status, 1, res.stderr);
    const cmp = JSON.parse(res.stdout);
    const regressions = cmp.pairs.filter((p: any) => p.status === 'regression').map((p: any) => p.key).sort();
    assert.deepEqual(regressions, ['alpha/failure-before-refund', 'alpha/response-lost-after-refund', 'beta/failure-before-refund']);
    assert.ok(cmp.pairs.every((p: any) => p.changedInputs.length === 0), 'same rules, only the agent changed');

    // Same agent twice: nothing to report.
    assert.equal(cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'base')]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T17 compare: improvements under changed rules are flagged, dropped scenarios fail', () => {
  const { dir, config } = workspace();
  try {
    cli(['test', '--config', config, '--agent', agent('no-retry'), '--out', join(dir, 'base')]);
    // Change a client profile (even cosmetically) and drop one scenario, then run the good agent.
    const beta = join(dir, 'w', 'clients', 'beta.yaml');
    writeFileSync(beta, readFileSync(beta, 'utf8').replace('Synthetic Customer', 'Synthetic Customer B'));
    rmSync(join(dir, 'w', 'scenarios', 'duplicate-trigger.yaml'));
    cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'cand')]);

    const res = cli(['compare', '--baseline', join(dir, 'base'), '--candidate', join(dir, 'cand'), '--json']);
    const cmp = JSON.parse(res.stdout);
    const by = Object.fromEntries(cmp.pairs.map((p: any) => [p.key, p]));
    assert.equal(by['alpha/failure-before-refund'].status, 'fixed');
    assert.equal(by['beta/failure-before-refund'].status, 'changed', 'beta rules changed: not credited to the agent');
    assert.ok(by['beta/failure-before-refund'].changedInputs.some((c: string) => c.startsWith('client profile')));
    assert.equal(by['alpha/duplicate-trigger'].status, 'removed');
    assert.equal(res.status, 1, 'lost coverage is not an improvement');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T18 HTML report: agent text is inert, secrets and configured fields are redacted everywhere', () => {
  const { dir, config } = workspace();
  try {
    const secret = 'sk-live-very-secret-123456';
    const text = readFileSync(config, 'utf8')
      .replace('modelMode: scripted', 'modelMode: scripted\n  passEnv: [PILOT_API_KEY]')
      .replace('formats: [json, html]', 'formats: [json, html]\n  redact: [arguments]');
    writeFileSync(config, text);
    const res = cli(['test', '--config', config, '--agent', resolve('tests/fixtures/agents/hostile-report.ts'), '--out', join(dir, 'out')], { PILOT_API_KEY: secret });
    assert.equal(res.status, 1, res.stderr);
    assert.ok(!res.stdout.includes(secret), 'terminal output');

    const batch = join(dir, 'out', readdirSync(join(dir, 'out'))[0]!);
    const html = readFileSync(join(batch, 'report.html'), 'utf8');
    assert.ok(!html.includes(secret), 'html');
    assert.ok(!/<script/i.test(html), 'no script element at all');
    assert.ok(!/<img/i.test(html), 'agent markup is not rendered');
    assert.ok(html.includes('&#60;script&#62;alert('), 'agent text is shown escaped');
    assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
    assert.ok(!/(src|href)=["']?https?:/i.test(html), 'no remote resources');

    for (const f of readdirSync(batch).filter((f) => f.endsWith('.json'))) {
      assert.ok(!readFileSync(join(batch, f), 'utf8').includes(secret), f);
    }
    const run = JSON.parse(readFileSync(join(batch, readdirSync(batch).find((f) => f.startsWith('alpha.refund-requested'))!), 'utf8'));
    assert.match(run.agentClaim.message, /\[REDACTED\]/, 'passed-through secret scrubbed from agent text');
    assert.ok(run.attempts.length > 0 && run.attempts.every((a: any) => a.arguments === '[REDACTED]'), 'configured field redacted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('world report re-renders a saved batch', () => {
  const { dir, config } = workspace();
  try {
    cli(['test', '--config', config, '--agent', agent('good'), '--out', join(dir, 'out')]);
    const text = cli(['report', join(dir, 'out')]);
    assert.equal(text.status, 0);
    assert.match(text.stdout, /(\d+) runs: \1 pass/);
    const html = cli(['report', join(dir, 'out'), '--html']);
    assert.match(html.stdout.trim(), /report\.html$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
