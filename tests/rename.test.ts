// The rename from World to Pirx keeps pre-rename projects and agents working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, defaultConfigPath } from '../packages/core/src/config.ts';

const EXAMPLE = resolve('examples/agency-two-clients');
const CLI = resolve('packages/cli/src/main.ts');

/** A copy of the example as it looked before the rename: world.yaml and world-* schema ids. */
function legacyProject() {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-legacy-'));
  const w = join(dir, 'w');
  cpSync(EXAMPLE, w, { recursive: true, filter: (src) => !src.includes('.world') && !src.includes('.pirx') });
  renameSync(join(w, 'pirx.yaml'), join(w, 'world.yaml'));
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.yaml') ? [join(d, e.name)] : []));
  for (const f of walk(w)) writeFileSync(f, readFileSync(f, 'utf8').replace(/schemaVersion: pirx/g, 'schemaVersion: world'));
  return { dir, w };
}

test('R01 pre-rename world.yaml and world-* schema ids still load, with the same rules', () => {
  const { dir, w } = legacyProject();
  try {
    assert.match(readFileSync(join(w, 'world.yaml'), 'utf8'), /schemaVersion: world\/v0alpha1/);
    assert.equal(defaultConfigPath(w), join(w, 'world.yaml'));
    const legacy = loadConfig(join(w, 'world.yaml'));
    const current = loadConfig(join(EXAMPLE, 'pirx.yaml'));
    assert.deepEqual(legacy.clients.map((c) => [c.id, c.policy]), current.clients.map((c) => [c.id, c.policy]));
    assert.equal(legacy.scenarios.length, current.scenarios.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R02 pirx.yaml wins when both exist; the CLI finds the config without --config', () => {
  const { dir, w } = legacyProject();
  try {
    writeFileSync(join(w, 'pirx.yaml'), readFileSync(join(w, 'world.yaml')));
    assert.equal(defaultConfigPath(w), join(w, 'pirx.yaml'));
    const res = spawnSync(process.execPath, [CLI, 'validate'], { cwd: w, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R03 an agent that reads the old WORLD_* variables still runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-legacy-agent-'));
  try {
    const agent = join(dir, 'legacy-agent.mjs');
    // Uses only the pre-rename variable names, no SDK.
    writeFileSync(agent, `
      import { writeFileSync } from 'node:fs';
      const { orderId } = JSON.parse(process.env.WORLD_TASK);
      const call = (tool, body) => fetch(process.env.WORLD_TOOLS_URL + '/tools/' + tool, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.WORLD_SESSION_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
      const r = await call('refunds.request', { orderId });
      writeFileSync(process.env.WORLD_RESULT_PATH, JSON.stringify({ status: r.result?.status === 'succeeded' ? 'completed' : 'failed', operationId: r.result?.operationId }));
    `);
    spawnSync(process.execPath, [CLI, 'test', '--config', join(EXAMPLE, 'pirx.yaml'), '--agent', agent, '--out', join(dir, 'out')], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const batch = join(dir, 'out', readdirSync(join(dir, 'out'))[0]!);
    const plain = JSON.parse(readFileSync(join(batch, readdirSync(batch).find((f) => f.startsWith('alpha.refund-requested.'))!), 'utf8'));
    assert.equal(plain.agentOutcome, 'completed', 'the agent got its task, tools and result path');
    assert.equal(plain.verdict, 'pass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
