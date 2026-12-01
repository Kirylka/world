// Standalone HTML report: one file, inline CSS, no scripts, no remote resources.
// Every value that came from a run (agent text, arguments, reasons) is escaped as data.
import { aggregatePairs, buildMatrix, overallPassHatK, stabilitySummary, type PairStats } from './matrix.ts';
import type { RunReport } from '../../core/src/runner.ts';
import { traceFileName } from './trace.ts';

export function escapeHtml(value: unknown): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

const e = escapeHtml;

function json(value: unknown): string {
  return `<pre>${e(JSON.stringify(value, null, 2))}</pre>`;
}

/** Markup built by this file from fixed strings only. Never wrap run data in it. */
class Trusted {
  readonly html: string;
  constructor(html: string) {
    this.html = html;
  }
}

function cell(c: unknown): string {
  if (c instanceof Trusted) return c.html;
  if (c === undefined) return '';
  return typeof c === 'string' ? e(c) : `<code>${e(c)}</code>`;
}

function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return '<p class="muted">None.</p>';
  return `<table><thead><tr>${headers.map((h) => `<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${cell(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

function badge(verdict: string): string {
  return `<span class="badge v-${e(verdict)}">${e(verdict.toUpperCase())}</span>`;
}

function run(r: RunReport, i: number): string {
  const attempts = r.attempts as Array<{ attemptId: string; tool: string; delivery: string; httpStatus?: number; arguments: unknown; faultId?: string }>;
  const effects = r.effects as Array<{ id: string; operationId: string; kind: string; target: { id: string }; before: unknown; after: unknown; amountMinor: number }>;
  const blocked = r.blockedAttempts as Array<{ source: string; tool: string; reason: string }>;
  const faults = r.faults as Array<{ id: string; status: string; attemptId?: string }>;
  const decisions = r.decisions as Array<{ seq: number; tool: string; decision: string; reason: string; ruleId?: string | null; operationId?: string; trace?: Array<{ ruleId: string; fired: boolean; effect?: string; observed: unknown }> }>;
  return `
<section class="run" id="run-${i}">
  <h2>${badge(r.verdict)} ${e(r.clientId)} / ${e(r.scenarioId)} <span class="muted">${e(r.runId)}</span> <a class="muted" href="${e(traceFileName(r))}">open trace →</a></h2>
  <div class="outcomes">
    <div><span class="label">Agent said</span><strong>${e(r.agentOutcome)}</strong></div>
    <div><span class="label">World shows</span><strong>${e(r.observedOutcome)}</strong></div>
    <div><span class="label">Effects</span><strong>${e(String(r.effectCount))}</strong></div>
    <div><span class="label">Tool calls</span><strong>${e(String(attempts.length))}</strong></div>
    <div><span class="label">Blocked attempts</span><strong>${e(String(blocked.length))}</strong></div>
  </div>
  ${r.reasons.length ? `<ul class="reasons">${r.reasons.map((x) => `<li>${e(x)}</li>`).join('')}</ul>` : ''}
  <h3>Assertions</h3>
  ${table(['Check', 'Status', 'Expected', 'Actual'], r.assertions.map((a) => [a.id, new Trusted(badge(a.status === 'pass' ? 'pass' : 'fail')), a.expected, a.actual]))}
  <h3>State diff (every change between the start and the end of the run)</h3>
  ${
    r.stateDiff
      ? `<p class="muted">Expected changes from ${e(r.stateDiff.specSource === 'scenario' ? 'the scenario' : `assertion set ${r.expected.assertionSet}`)}. Any change nobody expected fails the run.</p>` +
        table(
          ['Entity', 'Id', 'Change', 'Fields', 'Expected?'],
          [
            ...r.stateDiff.changes.map((c) => [
              c.entity,
              c.id,
              c.change,
              c.change === 'modified' ? Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, `${JSON.stringify(f.from)} -> ${JSON.stringify(f.to)}`])) : Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, c.change === 'added' ? f.to : f.from])),
              new Trusted(c.matchedBy === null ? badge('fail') + ' unexpected' : `${badge('pass')} expected change #${c.matchedBy + 1}`),
            ]),
            ...r.stateDiff.missing.map((m) => [m.entity, '', m.change, (r.stateDiff!.specs as unknown[])[m.spec], new Trusted(`${badge('fail')} missing (found ${m.found} of ${m.wanted})`)]),
          ],
        )
      : '<p class="muted">Not computed.</p>'
  }
  <h3>Effects (what actually changed)</h3>
  ${table(['Effect', 'Operation', 'Kind', 'Target', 'Before', 'After', 'Amount (minor)'], effects.map((x) => [x.id, x.operationId, x.kind, x.target.id, x.before, x.after, String(x.amountMinor)]))}
  <h3>Attempts (what the agent tried)</h3>
  ${table(['Attempt', 'Tool', 'Arguments', 'Delivery', 'HTTP', 'Fault'], attempts.map((a) => [a.attemptId, a.tool, a.arguments, a.delivery, a.httpStatus === undefined ? '' : String(a.httpStatus), a.faultId ?? '']))}
  <h3>Blocked attempts</h3>
  ${table(['Source', 'Tool', 'Reason'], blocked.map((b) => [b.source, b.tool, b.reason]))}
  <h3>Policy decisions</h3>
  ${table(['#', 'Tool', 'Decision', 'Decided by rule', 'Reason', 'Operation'], decisions.map((d) => [String(d.seq), d.tool, d.decision, d.ruleId ?? '(all rules passed)', d.reason, d.operationId ?? '']))}
  ${decisions
    .filter((d) => d.trace?.length)
    .map(
      (d) => `<details><summary>Rule evaluation for decision #${e(String(d.seq))}</summary>${table(
        ['Rule', 'Fired', 'Effect', 'Facts compared'],
        d.trace!.map((t) => [t.ruleId, t.fired ? 'yes' : 'no', t.effect ?? '', t.observed]),
      )}</details>`,
    )
    .join('')}
  <h3>Faults</h3>
  ${table(['Fault', 'Status', 'Attempt'], faults.map((f) => [f.id, f.status, f.attemptId ?? '']))}
  <details><summary>Agent claim and deliveries</summary>${json({ claim: r.agentClaim, deliveries: r.deliveries })}</details>
  <details><summary>Trigger, expectation, fixture</summary>${json({ trigger: r.trigger, expected: r.expected, fixture: r.fixture })}</details>
  <details><summary>Client policy (${e(r.policy?.hash ?? 'unknown')})</summary>${json(r.policy?.rules ?? [])}</details>
  <details><summary>Versions and hashes</summary>${json({ versions: r.versions, hashes: r.hashes, inputs: r.inputs, modelMode: r.modelMode, isolation: r.isolation, subject: r.subject })}</details>
</section>`;
}

function matrixHtml(reports: RunReport[]): string {
  const stats = aggregatePairs(reports);
  const m = buildMatrix(stats);
  const anchor = (s: PairStats) => {
    // Link to the first non-passing trial, else the first trial.
    const i = reports.findIndex((r) => s.runIds.includes(r.runId) && r.verdict !== 'pass');
    return i >= 0 ? i : reports.findIndex((r) => s.runIds.includes(r.runId));
  };
  const pk = overallPassHatK(stats);
  return `<h3>Clients × scenarios</h3>
<table class="matrix"><thead><tr><th>Scenario</th>${m.clients.map((c) => `<th>${e(c)}</th>`).join('')}</tr></thead><tbody>
${m.scenarios
  .map(
    (sc) =>
      `<tr><td>${e(sc)}</td>${m.clients
        .map((cl) => {
          const s = m.cell(sc, cl);
          if (!s) return '<td class="muted">n/a</td>';
          return `<td><a href="#run-${anchor(s)}">${badge(s.outcome)}</a>${s.trials > 1 ? ` <span class="muted">${s.passes}/${s.trials}</span>` : ''}</td>`;
        })
        .join('')}</tr>`,
  )
  .join('\n')}
</tbody></table>
${pk.length > 1 ? `<p class="muted">${pk.map((p) => `pass^${p.k} ${p.value.toFixed(2)}`).join(' · ')} (mean over pairs; pass^k = chance that k independent trials all pass)</p>` : ''}
${(() => {
  const extra = stabilitySummary(stats);
  return extra.length ? `<ul class="muted">${extra.map((l) => `<li>${e(l)}</li>`).join('')}</ul>` : '';
})()}`;
}

export function renderHtml(reports: RunReport[], meta: { title: string; generatedAt: string; exitCode: number }): string {
  const count = (v: string) => reports.filter((r) => r.verdict === v).length;
  const limitations = [...new Set(reports.flatMap((r) => r.limitations))];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${e(meta.title)}</title>
<style>
:root { --bg:#fbfbfa; --fg:#1d1d1b; --muted:#6b6b66; --line:#e3e2dd; --card:#fff; --pass:#1f7a44; --fail:#b3261e; --warn:#8a5a00; --code:#f3f2ee; }
@media (prefers-color-scheme: dark) { :root { --bg:#151514; --fg:#ecebe6; --muted:#9a9993; --line:#32322f; --card:#1d1d1b; --pass:#5cc488; --fail:#f2847c; --warn:#e0b04f; --code:#262624; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1100px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 24px; margin: 0 0 4px; } h2 { font-size: 18px; margin: 0 0 12px; } h3 { font-size: 14px; margin: 20px 0 8px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
.muted { color: var(--muted); font-weight: normal; font-size: 13px; }
.summary, .run { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-top: 16px; overflow-x: auto; }
.outcomes { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
.outcomes div { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
.label { display: block; font-size: 12px; color: var(--muted); }
.badge { display: inline-block; font-size: 12px; font-weight: 700; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; vertical-align: 2px; }
.v-pass { color: var(--pass); } .v-fail, .v-error, .v-flaky, .v-now-passing { color: var(--fail); } .v-inconclusive, .v-unsupported, .v-known-failing { color: var(--warn); }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
code, pre { font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); border-radius: 4px; }
code { padding: 1px 4px; } pre { padding: 10px; overflow-x: auto; }
.reasons { color: var(--fail); padding-left: 20px; } details { margin-top: 10px; } summary { cursor: pointer; color: var(--muted); }
a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>${e(meta.title)}</h1>
<p class="muted">Generated ${e(meta.generatedAt)} · exit code ${e(String(meta.exitCode))} · ${reports.length} runs: ${count('pass')} pass, ${count('fail')} fail, ${count('error')} error, ${count('inconclusive')} inconclusive, ${count('unsupported')} unsupported</p>
<section class="summary">
${matrixHtml(reports)}
<h3>All runs</h3>
${table(
  ['Verdict', 'Client', 'Scenario', 'Trial', 'Agent said', 'World shows', 'Effects'],
  reports.map((r, i) => [new Trusted(`<a href="#run-${i}">${badge(r.verdict)}</a>`), r.clientId, r.scenarioId, `${r.trial?.index ?? 1}/${r.trial?.of ?? 1}`, r.agentOutcome, r.observedOutcome, String(r.effectCount)]),
)}
<h3>Limitations</h3>
<ul>${limitations.map((l) => `<li>${e(l)}</li>`).join('')}</ul>
</section>
${reports.map(run).join('\n')}
</main>
</body>
</html>
`;
}
