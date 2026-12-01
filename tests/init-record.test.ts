// `pirx init` scaffolding and `pirx record` drafts of expected state changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { loadConfig } from '../packages/core/src/config.ts';
import { runMatrix } from '../packages/core/src/runner.ts';
import { recordRun } from '../packages/core/src/record.ts';

const CLI = resolve('packages/cli/src/main.ts');
const pirx = (args: string[], cwd = process.cwd()) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const tmp = () => mkdtempSync(join(tmpdir(), 'pirx-init-'));
const snapshot = (dir: string) => {
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === '.pirx' ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  return Object.fromEntries(walk(dir).map((f) => [f, readFileSync(f, 'utf8')]));
};

test('I01 pirx init: a project that validates and passes out of the box; never overwrites without --force', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'proj');
    const init = pirx(['init', p]);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /pirx test --agent agents\/agent\.mjs/);
    assert.equal(pirx(['validate'], p).status, 0);
    const run = pirx(['test', '--agent', 'agents/agent.mjs'], p);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /4 runs: 4 pass/);

    writeFileSync(join(p, 'clients', 'acme.yaml'), '# mine\n' + readFileSync(join(p, 'clients', 'acme.yaml'), 'utf8'));
    const before = snapshot(p);
    const again = pirx(['init', p]);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /would overwrite .*pirx\.yaml/);
    assert.deepEqual(snapshot(p), before, 'nothing touched');
    assert.equal(pirx(['init', p, '--force']).status, 0);
    assert.doesNotMatch(readFileSync(join(p, 'clients', 'acme.yaml'), 'utf8'), /# mine/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('I02 record drafts match the run they came from, on every cell of the agency example', async () => {
  const config = loadConfig(resolve('examples/agency-four-clients/pirx.yaml'));
  const reports = await runMatrix(config, resolve('examples/agency-four-clients/agents/desk-agent.ts'));
  assert.equal(reports.length, 48);
  for (const r of reports) {
    const rec = recordRun(r);
    assert.ok(!('error' in rec), `${r.clientId}/${r.scenarioId}`);
    assert.ok(rec.verified, `${r.clientId}/${r.scenarioId}: draft claims exactly the observed changes`);
    const text = JSON.stringify(rec.draft.specs);
    assert.doesNotMatch(text, /"(op|eff|note)_\d{4}"/, 'no service-generated ids pinned');
    assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT/, 'no timestamps pinned');
  }
  // Refunds are expressed through references, so the draft survives a different order amount.
  const simple = recordRun(reports.find((r) => r.clientId === 'northwind' && r.scenarioId === 'simple-refund')!);
  assert.ok(!('error' in simple));
  const order = simple.draft.specs.find((s) => s.entity === 'order')!;
  assert.deepEqual(order, {
    entity: 'order',
    change: 'modified',
    id: '$case.orderId',
    fields: { refundedMinor: { from: '$order.refundedMinor', to: '$refund.orderRefundedMinorAfter' }, status: { from: '$order.status', to: '$refund.orderStatusAfter' } },
  });
});

test('I03 pasting a recorded draft into the scenario passes; record itself never edits a scenario', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'proj');
    assert.equal(pirx(['init', p]).status, 0);
    const before = snapshot(p);
    const rec = pirx(['record', '--agent', 'agents/agent.mjs', '--scenario', 'simple-refund'], p);
    assert.equal(rec.status, 0, rec.stderr);
    const after = snapshot(p);
    assert.deepEqual(after, before, 'record wrote nothing into the project');
    assert.match(rec.stdout, /# DRAFT by `pirx record`/);
    assert.match(rec.stdout, /not what it should change/);
    assert.doesNotMatch(rec.stdout, /terminalStatus|assertionSet|decidedBy|verdict/, 'only changes, never verdicts');

    // Paste each client's draft under its expectations: the scenario still passes.
    const drafts = rec.stdout.split(/(?=^# DRAFT)/m);
    const file = join(p, 'scenarios', 'simple-refund.yaml');
    let yaml = readFileSync(file, 'utf8');
    for (const client of ['acme', 'globex']) {
      const d = drafts.find((x) => x.includes(`(${client} / simple-refund`))!;
      const changes = (parse(d) as { changes: unknown[] }).changes;
      assert.ok(changes.length >= 3);
      const block = d.slice(d.indexOf('changes:')).trimEnd().split('\n').map((l) => `    ${l}`).join('\n');
      yaml = yaml.replace(new RegExp(`(  ${client}:\\n    terminalStatus: completed\\n    assertionSet: refund-confirmed-once\\n)`), `$1${block}\n`);
    }
    assert.equal((yaml.match(/changes:/g) ?? []).length, 2);
    writeFileSync(file, yaml);
    const run = pirx(['test', '--agent', 'agents/agent.mjs'], p);
    assert.equal(run.status, 0, run.stdout + run.stderr);

    // --out writes a separate draft file, never an existing one.
    const out = join(p, 'draft.yaml');
    assert.equal(pirx(['record', '--agent', 'agents/agent.mjs', '--scenario', 'needs-approval', '--client', 'globex', '--out', out], p).status, 0);
    assert.match(readFileSync(out, 'utf8'), /needs_approval/);
    assert.equal(pirx(['record', '--agent', 'agents/agent.mjs', '--scenario', 'needs-approval', '--out', out], p).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('I04 a draft from a wrong agent says so', () => {
  const res = pirx([
    'record', '--config', resolve('examples/agency-two-clients/pirx.yaml'), '--agent', resolve('examples/agency-two-clients/agents/false-success.ts'),
    '--scenario', 'refund-requested', '--client', 'alpha',
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Careful: this run also failed .*agent-terminal-status|Careful: this run also failed/);
  assert.match(res.stdout, /changes: \[\]/);
  assert.ok(!existsSync(resolve('examples/agency-two-clients/draft.yaml')));
});
