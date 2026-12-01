// Terminal and JSON reports. Agent text is data: it is printed escaped, never interpreted.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunReport } from '../../core/src/runner.ts';
import { renderHtml } from './html.ts';
import { renderTrace, traceFileName } from './trace.ts';
import { markdownSummary } from './markdown.ts';
import { junitXml } from './junit.ts';
import { aggregatePairs, formatMatrix, overallPassHatK, stabilitySummary } from './matrix.ts';

export function writeReports(
  directory: string,
  reports: RunReport[],
  exitCode: number,
  formats: Array<'json' | 'html'> = ['json'],
): { dir: string; summaryPath: string; htmlPath?: string; runPaths: string[] } {
  const batch = `batch_${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}_${reports[0]?.runId.slice(4, 10) ?? 'empty'}`;
  const dir = join(directory, batch);
  mkdirSync(dir, { recursive: true });
  const runPaths = reports.map((r) => {
    const p = join(dir, `${r.clientId}.${r.scenarioId}.${r.runId}.json`);
    writeFileSync(p, JSON.stringify(r, null, 2) + '\n');
    return p;
  });
  const summaryPath = join(dir, 'summary.json');
  writeFileSync(
    summaryPath,
    JSON.stringify(
      {
        schemaVersion: 'pirx-summary/v0alpha1',
        exitCode,
        runs: reports.map((r) => ({ runId: r.runId, clientId: r.clientId, scenarioId: r.scenarioId, trial: r.trial?.index ?? 1, verdict: r.verdict, agentOutcome: r.agentOutcome, observedOutcome: r.observedOutcome, effectCount: r.effectCount })),
        pairs: aggregatePairs(reports),
        passHatK: overallPassHatK(aggregatePairs(reports)),
      },
      null,
      2,
    ) + '\n',
  );
  // CI-friendly copies: a markdown summary and JUnit XML, next to the JSON.
  writeFileSync(join(dir, 'summary.md'), markdownSummary(reports));
  writeFileSync(join(dir, 'junit.xml'), junitXml(reports));
  let htmlPath: string | undefined;
  if (formats.includes('html')) {
    htmlPath = join(dir, 'report.html');
    // One offline trace per run, linked from report.html.
    for (const r of reports) writeFileSync(join(dir, traceFileName(r)), renderTrace(r));
    writeFileSync(htmlPath, renderHtml(reports, { title: 'Pirx test report', generatedAt: new Date().toISOString(), exitCode }));
  }
  return { dir, summaryPath, ...(htmlPath ? { htmlPath } : {}), runPaths };
}

const color = (code: number) => (s: string) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = color(31);
const green = color(32);
const yellow = color(33);
const dim = color(2);

/** Strip control characters so agent-supplied text cannot drive the terminal. */
function safe(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

export function formatTerminal(reports: RunReport[]): string {
  const lines: string[] = [];
  // With repeated trials, passing runs are summarized by the matrix instead of listed.
  const repeated = reports.some((r) => (r.trial?.of ?? 1) > 1);
  for (const r of reports) {
    if (repeated && r.verdict === 'pass') continue;
    const known = r.knownFailing && !r.knownFailing.expired && r.verdict === 'fail';
    const mark = r.verdict === 'pass' ? green('PASS') : known ? yellow('KNOWN') : r.verdict === 'fail' ? red('FAIL') : yellow(r.verdict.toUpperCase());
    lines.push(`${mark}  ${r.clientId} / ${r.scenarioId}${repeated ? ` (trial ${r.trial?.index}/${r.trial?.of})` : ''}  ${dim(r.runId)}`);
    lines.push(`      agent said: ${r.agentOutcome}   world shows: ${r.observedOutcome}   effects: ${r.effectCount}   tool calls: ${r.attempts.length}`);
    const ruled = (r.decisions as Array<{ decision: string; reason: string; ruleId?: string | null }>).filter((d) => d.decision !== 'allow');
    if (ruled.length) lines.push(`      policy: ${ruled.map((d) => `${d.decision} by ${d.ruleId ?? '?'} (${d.reason})`).join(', ')}`);
    const blocked = r.blockedAttempts as Array<{ source: string; tool: string; reason: string }>;
    if (blocked.length) {
      const first = blocked.slice(0, 3).map((b) => `${b.tool} ${b.reason}`).join(', ');
      lines.push(`      blocked attempts: ${blocked.length} (${first}${blocked.length > 3 ? ', …' : ''})`);
    }
    if (r.stateDiff) {
      const d = r.stateDiff;
      const touched = d.changes.map((c) => `${c.entity} ${c.change}`);
      lines.push(`      state diff: ${d.changes.length === 0 ? 'no changes' : `${d.changes.length} change${d.changes.length === 1 ? '' : 's'} (${touched.join(', ')})`}${d.ok ? ', all expected' : `, ${d.unexpected.length} unexpected, ${d.missing.length} missing`}`);
    }
    const resets = (r.attempts as Array<{ delivery: string }>).filter((a) => a.delivery === 'connection_reset').length;
    const faults = (r.faults as Array<{ id: string; status: string }>).map((f) => `${f.id}=${f.status}`);
    if (faults.length) lines.push(`      faults: ${faults.join(', ')}${resets ? ` (${resets} connection reset)` : ''}`);
    for (const reason of r.reasons) lines.push(`      ${red('✗')} ${safe(reason)}`);
  }
  const count = (v: string) => reports.filter((r) => r.verdict === v).length;
  const pairs = aggregatePairs(reports);
  if (pairs.length > 1 || repeated) lines.push('', formatMatrix(pairs));
  else {
    const extra = stabilitySummary(pairs);
    if (extra.length) lines.push('', ...extra);
  }
  lines.push('');
  lines.push(`${reports.length} runs: ${count('pass')} pass, ${count('fail')} fail, ${count('error')} error, ${count('inconclusive')} inconclusive, ${count('unsupported')} unsupported`);
  return lines.join('\n');
}
