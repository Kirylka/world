// Trace viewer: one self-contained HTML file per run, readable offline (idea from Playwright's
// trace viewer; no code borrowed). One timeline on the gateway's clock:
//   agent start -> each tool call (arguments, injected fault, rule decisions with every rule's
//   facts, exactly what the call changed, what the agent received) -> agent end (claim, stderr)
// followed by the verdict: failed checks and the run's whole state diff.
// No scripts: <details> for drill-down, CSP default-src 'none'. Run data is always escaped.
import type { RunReport } from '../../core/src/runner.ts';
import { escapeHtml as e } from './html.ts';

interface Attempt {
  attemptId: string;
  seq: number;
  tool: string;
  arguments: unknown;
  delivery: string;
  httpStatus?: number;
  faultId?: string;
  atMs?: number;
  durationMs?: number;
  journalSeq?: number;
  response?: unknown;
}
interface Decision {
  seq: number;
  tool: string;
  decision: string;
  reason: string;
  ruleId?: string | null;
  operationId?: string;
  trace?: Array<{ ruleId: string; fired: boolean; effect?: string; observed: Record<string, unknown> }>;
}
interface Journal {
  seq: number;
  tool: string;
  ok: boolean;
  httpStatus: number;
  reason?: string;
  decisionSeqs: number[];
  changes: Array<{ entity: string; id: string; change: string; fields: Record<string, { from?: unknown; to?: unknown }> }>;
}
interface Delivery {
  delivery: number;
  claim: { status: string; operationId?: string; message?: string } | null;
  problem?: string;
  exitCode: number | null;
  durationMs: number;
  startedAtMs?: number;
  stderrTail?: string;
}

const ms = (n: number | undefined) => (n === undefined ? '' : `+${n.toFixed(1)} ms`);
const pre = (v: unknown) => `<pre>${e(typeof v === 'string' ? v : JSON.stringify(v, null, 2))}</pre>`;
const fmt = (v: unknown) => (v === undefined ? '∅' : JSON.stringify(v));

function changeLine(c: Journal['changes'][number], claim?: string): string {
  const fields =
    c.change === 'modified'
      ? Object.entries(c.fields).map(([k, f]) => `<code>${e(k)}</code> ${e(fmt(f.from))} → ${e(fmt(f.to))}`).join(', ')
      : `${Object.keys(c.fields).length} fields`;
  return `<li class="chg chg-${e(c.change)}"><b>${e(c.entity)} ${e(c.id)}</b> ${e(c.change)} ${c.change === 'modified' ? fields : `<details><summary>${fields}</summary>${pre(Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, c.change === 'added' ? f.to : f.from])))}</details>`}${claim ? ` <span class="tag ${claim === 'unexpected' ? 'bad' : 'ok'}">${e(claim)}</span>` : ''}</li>`;
}

function decisionBlock(d: Decision): string {
  const cls = d.decision === 'allow' ? 'ok' : d.decision === 'deny' ? 'bad' : 'warn';
  const rules = d.trace?.length
    ? `<details><summary>${d.trace.length} rules evaluated</summary><table><thead><tr><th>Rule</th><th>Fired</th><th>Facts compared</th></tr></thead><tbody>${d.trace
        .map((t) => `<tr${t.ruleId === d.ruleId ? ' class="decisive"' : ''}><td><code>${e(t.ruleId)}</code></td><td>${t.fired ? e(t.effect ?? 'yes') : 'passes'}</td><td>${Object.entries(t.observed).map(([k, v]) => `${e(k)}=${e(String(v))}`).join(' · ')}</td></tr>`)
        .join('')}</tbody></table></details>`
    : '';
  return `<div class="decision"><span class="tag ${cls}">${e(d.decision)}</span> by <code>${e(d.ruleId ?? 'no rule (all passed)')}</code> · ${e(d.reason)}${d.operationId ? ` · ${e(d.operationId)}` : ''}${rules}</div>`;
}

export function renderTrace(r: RunReport): string {
  const attempts = (r.attempts as Attempt[]).slice().sort((a, b) => (a.atMs ?? a.seq) - (b.atMs ?? b.seq));
  const decisions = new Map((r.decisions as Decision[]).map((d) => [d.seq, d]));
  const journal = new Map(((r.journal ?? []) as Journal[]).map((j) => [j.seq, j]));
  const deliveries = (r.deliveries ?? []) as Delivery[];
  const faults = (r.faults ?? []) as Array<{ id: string; status: string }>;

  type Ev = { at: number; order: number; html: string };
  const events: Ev[] = [];
  for (const d of deliveries) {
    const at = d.startedAtMs ?? 0;
    events.push({
      at,
      order: 0,
      html: `<div class="ev lane-agent"><div class="t">${ms(at)}</div><div class="body"><h3>Agent started${deliveries.length > 1 ? ` (delivery ${d.delivery} of ${deliveries.length})` : ''}</h3><p class="muted">case ${e(r.trigger.caseId)} · order ${e(r.trigger.orderId)}</p><blockquote>${e(r.trigger.message)}</blockquote>${(r.trigger as { request?: unknown }).request ? `<p class="muted">ticket fields: <code>${e(JSON.stringify((r.trigger as { request?: unknown }).request))}</code></p>` : ''}</div></div>`,
    });
    const end = at + d.durationMs;
    events.push({
      at: end,
      order: 2,
      html: `<div class="ev lane-agent"><div class="t">${ms(end)}</div><div class="body"><h3>Agent finished${deliveries.length > 1 ? ` (delivery ${d.delivery})` : ''}: claims <code>${e(d.claim?.status ?? 'nothing')}</code></h3>${d.problem ? `<p class="bad-text">problem: ${e(d.problem)}${d.exitCode !== null ? ` (exit ${e(String(d.exitCode))})` : ''}</p>` : ''}${d.claim?.message ? `<blockquote>${e(d.claim.message)}</blockquote>` : ''}${d.stderrTail ? `<details><summary>stderr (last 4 KB)</summary>${pre(d.stderrTail)}</details>` : ''}</div></div>`,
    });
  }

  for (const a of attempts) {
    const j = a.journalSeq !== undefined ? journal.get(a.journalSeq) : undefined;
    const ds = (j?.decisionSeqs ?? []).map((s) => decisions.get(s)).filter((d): d is Decision => !!d);
    const lost = a.delivery === 'connection_reset';
    const status =
      a.delivery === 'connection_reset'
        ? `<span class="tag bad">connection reset${j ? ' after the service committed' : ' before the service ran'}</span>`
        : a.delivery === 'rejected'
          ? `<span class="tag bad">${e(String(a.httpStatus ?? ''))} rejected by the gateway</span>`
          : a.delivery === 'in_flight'
            ? '<span class="tag warn">still running when the run ended</span>'
            : `<span class="tag ${(a.httpStatus ?? 500) < 400 ? 'ok' : 'warn'}">${e(String(a.httpStatus))}</span>`;
    events.push({
      at: a.atMs ?? 0,
      order: 1,
      html: `<div class="ev lane-tool"><div class="t">${ms(a.atMs)}${a.durationMs !== undefined ? `<br><span class="muted">${a.durationMs.toFixed(1)} ms</span>` : ''}</div><div class="body">
<h3><code>${e(a.tool)}</code> ${status} <span class="muted">${e(a.attemptId)}</span></h3>
<p class="args"><code>${e(JSON.stringify(a.arguments))}</code></p>
${a.faultId ? `<p class="fault">⚡ injected fault <code>${e(a.faultId)}</code></p>` : ''}
${ds.map(decisionBlock).join('')}
${j && j.changes.length ? `<ul class="changes">${j.changes.map((c) => changeLine(c)).join('')}</ul>` : j ? '<p class="muted">no state change</p>' : ''}
${lost ? '<p class="muted">The agent never received a response.</p>' : a.response !== undefined ? `<details><summary>what the agent received</summary>${pre(a.response)}</details>` : ''}
</div></div>`,
    });
  }
  events.sort((x, y) => x.at - y.at || x.order - y.order);

  const diff = r.stateDiff;
  const failed = r.assertions.filter((a) => a.status === 'fail');
  const verdictCls = r.verdict === 'pass' ? 'ok' : r.verdict === 'fail' || r.verdict === 'error' ? 'bad' : 'warn';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${e(`Trace ${r.clientId} / ${r.scenarioId}`)}</title>
<style>
:root { --bg:#fbfbfa; --fg:#1d1d1b; --muted:#6b6b66; --line:#e3e2dd; --card:#fff; --ok:#1f7a44; --bad:#b3261e; --warn:#8a5a00; --code:#f3f2ee; --agent:#3b5bdb; --tool:#868e96; }
@media (prefers-color-scheme: dark) { :root { --bg:#151514; --fg:#ecebe6; --muted:#9a9993; --line:#32322f; --card:#1d1d1b; --ok:#5cc488; --bad:#f2847c; --warn:#e0b04f; --code:#262624; --agent:#8ea2ff; --tool:#adb5bd; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1000px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 28px 0 8px; } h3 { font-size: 14px; margin: 0 0 4px; }
.muted { color: var(--muted); font-weight: normal; font-size: 12px; }
.ev { display: grid; grid-template-columns: 96px 1fr; gap: 12px; border-left: 3px solid var(--line); padding: 8px 0 8px 12px; margin-left: 4px; }
.lane-agent { border-left-color: var(--agent); } .lane-tool { border-left-color: var(--tool); }
.t { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted); text-align: right; }
.body { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; min-width: 0; overflow-wrap: anywhere; }
.tag { display: inline-block; font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; border: 1px solid currentColor; }
.ok { color: var(--ok); } .bad, .bad-text { color: var(--bad); } .warn { color: var(--warn); }
.decision { margin: 6px 0; } .fault { color: var(--warn); margin: 4px 0; }
.changes { margin: 6px 0; padding-left: 18px; } .chg-added b { color: var(--ok); } .chg-removed b { color: var(--bad); }
blockquote { margin: 6px 0; padding: 4px 10px; border-left: 3px solid var(--line); color: var(--muted); }
code, pre { font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); border-radius: 4px; }
code { padding: 1px 4px; } pre { padding: 8px; overflow-x: auto; white-space: pre-wrap; }
table { border-collapse: collapse; width: 100%; font-size: 12px; margin-top: 6px; } th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr.decisive td { font-weight: 700; } summary { cursor: pointer; color: var(--muted); } .args { margin: 2px 0; }
.verdict { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin-top: 16px; }
@media (max-width: 600px) { .ev { grid-template-columns: 1fr; } .t { text-align: left; } }
</style>
</head>
<body>
<main>
<h1>${e(r.clientId)} / ${e(r.scenarioId)} <span class="tag ${verdictCls}">${e(r.verdict.toUpperCase())}</span></h1>
<p class="muted">${e(r.runId)}${(r.trial?.of ?? 1) > 1 ? ` · trial ${e(String(r.trial!.index))}/${e(String(r.trial!.of))}` : ''} · World clock ${e(r.fixture.clock)} · policy ${e(r.policy?.hash ?? '')} · ${attempts.length} tool calls · faults: ${faults.length ? faults.map((f) => `${e(f.id)}=${e(f.status)}`).join(', ') : 'none'}</p>
<div class="verdict">
<p><b>Agent said</b> <code>${e(r.agentOutcome)}</code> · <b>World shows</b> <code>${e(r.observedOutcome)}</code> · <b>effects</b> ${e(String(r.effectCount))}</p>
${failed.length ? `<ul>${r.reasons.map((x) => `<li class="bad-text">${e(x)}</li>`).join('')}</ul>` : '<p class="ok">Every check passed.</p>'}
</div>
<h2>Timeline</h2>
${events.map((x) => x.html).join('\n')}
<h2>Whole-run state diff ${diff ? (diff.ok ? '<span class="tag ok">all expected</span>' : `<span class="tag bad">${e(String(diff.unexpected.length))} unexpected · ${e(String(diff.missing.length))} missing</span>`) : ''}</h2>
${diff ? `<ul class="changes">${diff.changes.map((c) => changeLine(c as Journal['changes'][number], c.matchedBy === null ? 'unexpected' : `expected #${c.matchedBy + 1}`)).join('')}${diff.missing.map((m) => `<li class="bad-text">missing: ${e(m.entity)} ${e(m.change)} (found ${e(String(m.found))} of ${e(String(m.wanted))})</li>`).join('')}</ul>` : '<p class="muted">Not computed.</p>'}
</main>
</body>
</html>
`;
}

export function traceFileName(r: RunReport): string {
  return `trace.${r.clientId}.${r.scenarioId}.${r.runId}.html`.replace(/[^A-Za-z0-9._-]/g, '_');
}
