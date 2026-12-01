// packages/vitest: runPirx runs exactly one cell, and the matchers read its verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { runPirx, pirxMatchers, describePirxRun } from '../packages/vitest/src/index.ts';

const CONFIG = resolve('examples/agency-four-clients/pirx.yaml');
const agent = (name: string) => resolve('examples/vitest-evals/agents', `${name}.ts`);

test('runPirx runs one cell and returns the reply next to the verdict', async () => {
  const run = await runPirx({ config: CONFIG, agent: agent('honest'), client: 'northwind', scenario: 'high-value-refund' });
  assert.equal(run.verdict, 'pass');
  assert.equal(run.report.clientId, 'northwind');
  assert.equal(run.report.scenarioId, 'high-value-refund');
  assert.match(run.reply ?? '', /passed order order_001 to our refunds team/);
  assert.equal(pirxMatchers.toPassPirx.call({}, run).pass, true);
});

test('a reply that promises an escalation does not pass when the case was never escalated', async () => {
  const run = await runPirx({ config: CONFIG, agent: agent('promises-escalation'), client: 'northwind', scenario: 'high-value-refund' });
  assert.match(run.reply ?? '', /passed order order_001 to our refunds team/);
  assert.equal(run.verdict, 'fail');
  assert.deepEqual(run.failedChecks.sort(), ['case-status', 'state-diff']);
  const m = pirxMatchers.toPassPirx.call({}, run);
  assert.equal(m.pass, false);
  assert.match(m.message(), /northwind \/ high-value-refund: pirx verdict fail/);
  assert.match(m.message(), /case-status: expected "escalated", got "open"/);
  assert.equal(pirxMatchers.toFailPirxCheck.call({}, run, 'state-diff').pass, true);
  assert.equal(pirxMatchers.toFailPirxCheck.call({}, run, 'agent-terminal-status').pass, false);
});

test('matchers accept a JSON copy of a run and describe it without the report', () => {
  const copy = { verdict: 'fail' as const, claimedStatus: 'completed', observedOutcome: 'approval_required', reasons: ['agent-claim-backed-by-state: expected x, got y'] };
  assert.equal(pirxMatchers.toFailPirxCheck.call({}, copy, 'agent-claim-backed-by-state').pass, true);
  assert.match(describePirxRun(copy), /agent claimed: completed\n {2}World shows: {3}approval_required/);
  assert.equal(pirxMatchers.toPassPirx.call({}, { nope: 1 }).pass, false);
});

test('runPirx names the cell it cannot find', async () => {
  await assert.rejects(runPirx({ config: CONFIG, agent: agent('honest'), client: 'nobody', scenario: 'simple-refund' }), /no client "nobody".*have: /);
  await assert.rejects(runPirx({ config: CONFIG, agent: agent('honest'), client: 'northwind', scenario: 'nope' }), /no scenario "nope"/);
});
