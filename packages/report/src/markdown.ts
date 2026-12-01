// Markdown for CI: a GitHub step summary, a PR comment, or a CircleCI artifact.
// Report text can carry agent output, so everything that is not ours is escaped: no tables
// broken by "|", no HTML, no links, no @mentions, no control characters.
import type { RunReport } from '../../core/src/runner.ts';
import type { Comparison, PairStatus } from './compare.ts';
import { aggregatePairs, buildMatrix, overallPassHatK, stabilitySummary } from './matrix.ts';
import { exitCodeFor } from '../../core/src/runner.ts';

export function md(text: string, max = 300): string {
  const s = String(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\\`*_{}[\]()#+!|<>~]/g, (c) => `\\${c}`)
    .replace(/@/g, '@\u200b') // never notify anyone
    .replace(/(https?):\/\//gi, '$1\u200b://'); // never autolink
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const ICON: Record<string, string> = { pass: '✅', fail: '❌', flaky: '🎲 flaky', 'known-failing': '🐞 known', 'now-passing': '❗ now passes', error: '💥', inconclusive: '⚠️', unsupported: '➖' };

export function markdownSummary(reports: RunReport[], opts: { title?: string; maxFailures?: number } = {}): string {
  const stats = aggregatePairs(reports);
  const m = buildMatrix(stats);
  const count = (v: string) => reports.filter((r) => r.verdict === v).length;
  const passed = count('pass');
  const ok = exitCodeFor(reports) === 0;
  const lines = [
    `### ${ok ? '✅' : '❌'} ${md(opts.title ?? 'Pirx')}: ${passed}/${reports.length} runs pass`,
    '',
    `${count('fail')} fail · ${count('error')} error · ${count('inconclusive')} inconclusive · ${count('unsupported')} unsupported`,
    '',
    `| Scenario | ${m.clients.map((c) => md(c)).join(' | ')} |`,
    `| --- | ${m.clients.map(() => ':---:').join(' | ')} |`,
  ];
  for (const s of m.scenarios) {
    lines.push(
      `| ${md(s)} | ${m.clients
        .map((c) => {
          const p = m.cell(s, c);
          if (!p) return '·';
          return `${ICON[p.outcome] ?? md(p.outcome)}${p.trials > 1 ? ` ${p.passes}/${p.trials}` : ''}`;
        })
        .join(' | ')} |`,
    );
  }
  const pk = overallPassHatK(stats);
  if (pk.length > 1) lines.push('', pk.map((p) => `pass^${p.k} **${p.value.toFixed(2)}**`).join(' · '));
  const extra = stabilitySummary(stats);
  if (extra.length) lines.push('', ...extra.map((l) => `- ${md(l)}`));

  const failing = reports.filter((r) => r.verdict !== 'pass');
  if (failing.length) {
    const max = opts.maxFailures ?? 20;
    lines.push('', `<details><summary>${failing.length} run${failing.length === 1 ? '' : 's'} not passing</summary>`, '');
    for (const r of failing.slice(0, max)) {
      const trial = (r.trial?.of ?? 1) > 1 ? ` (trial ${r.trial!.index}/${r.trial!.of})` : '';
      lines.push(`**${md(r.clientId)} / ${md(r.scenarioId)}**${trial}: agent said ${md(r.agentOutcome)}, World shows ${md(r.observedOutcome)}`);
      for (const reason of r.reasons.slice(0, 6)) lines.push(`- ${md(reason)}`);
      if (r.reasons.length > 6) lines.push(`- … ${r.reasons.length - 6} more in the HTML report`);
      lines.push('');
    }
    if (failing.length > max) lines.push(`… and ${failing.length - max} more in the HTML report.`, '');
    lines.push('</details>');
  }
  return lines.join('\n') + '\n';
}

const STATUS_LABEL: Record<PairStatus, string> = {
  regression: '🔻 regression',
  removed: '🗑️ removed',
  fixed: '🔺 fixed',
  changed: '🔁 passes now, rules changed',
  added: '🆕 new',
  'still-failing': 'still failing',
  'still-passing': 'pass',
};

export function markdownComparison(cmp: Comparison): string {
  const interesting = cmp.pairs.filter((p) => p.status !== 'still-passing');
  const ok = cmp.exitCode === 0;
  const lines = [
    `### ${ok ? '✅' : cmp.exitCode === 2 ? '⚠️' : '❌'} Compared with the baseline: ${cmp.regressions} regression${cmp.regressions === 1 ? '' : 's'}, ${cmp.removed} removed`,
    '',
  ];
  if (cmp.unfairImprovements) lines.push(`${cmp.unfairImprovements} pair(s) pass now but their rules changed, so they are not credited to the agent.`, '');
  if (interesting.length === 0) {
    lines.push(`All ${cmp.pairs.length} client × scenario pairs pass in both runs.`);
    return lines.join('\n') + '\n';
  }
  lines.push('| Pair | Change | Baseline → candidate | Why |', '| --- | --- | --- | --- |');
  for (const p of interesting) {
    const rates = p.baselineRate ? ` (${p.baselineRate} → ${p.candidateRate})` : '';
    const why = [
      ...p.changedInputs.map((c) => `changed: ${md(c, 80)}`),
      ...p.ruleChanges.map((c) => md(c, 120)),
      ...(p.decidedBy ? [`decided by ${md(p.decidedBy.baseline ?? 'no rule')} → ${md(p.decidedBy.candidate ?? 'no rule')}`] : []),
    ].join('<br>');
    lines.push(`| ${md(p.key)} | ${STATUS_LABEL[p.status]} | ${md(p.baseline ?? '-')} → ${md(p.candidate ?? '-')}${rates} | ${why} |`);
  }
  return lines.join('\n') + '\n';
}
