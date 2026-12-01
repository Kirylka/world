// JUnit XML, so CI systems (CircleCI test insights, GitHub test reporters) show one test
// per client x scenario run. One <testsuite> per client.
import type { RunReport } from '../../core/src/runner.ts';

function x(s: string): string {
  return String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function junitXml(reports: RunReport[], name = 'pirx'): string {
  const clients = [...new Set(reports.map((r) => r.clientId))];
  const suites = clients.map((client) => {
    const runs = reports.filter((r) => r.clientId === client);
    const known = (r: RunReport) => r.verdict === 'fail' && !!r.knownFailing && !r.knownFailing.expired;
    const cases = runs.map((r) => {
      const trial = (r.trial?.of ?? 1) > 1 ? ` [trial ${r.trial!.index}/${r.trial!.of}]` : '';
      const head = `    <testcase classname="${x(`${name}.${client}`)}" name="${x(r.scenarioId + trial)}" time="${(r.durationMs / 1000).toFixed(3)}"`;
      const body = r.reasons.join('\n');
      const summary = `agent said ${r.agentOutcome}, World shows ${r.observedOutcome}`;
      if (r.verdict === 'pass') return `${head}/>`;
      if (known(r)) return `${head}>\n      <skipped message="${x(`known failing (owner ${r.knownFailing!.owner}, until ${r.knownFailing!.expires}): ${r.knownFailing!.reason}`)}"/>\n    </testcase>`;
      if (r.verdict === 'fail') return `${head}>\n      <failure message="${x(summary)}" type="fail">${x(body)}</failure>\n    </testcase>`;
      if (r.verdict === 'unsupported') return `${head}>\n      <skipped message="${x(body || 'unsupported')}"/>\n    </testcase>`;
      return `${head}>\n      <error message="${x(`${r.verdict}: ${summary}`)}" type="${x(r.verdict)}">${x(body)}</error>\n    </testcase>`;
    });
    const n = (v: string) => runs.filter((r) => r.verdict === v).length;
    const time = runs.reduce((a, r) => a + r.durationMs, 0) / 1000;
    return `  <testsuite name="${x(`${name}.${client}`)}" tests="${runs.length}" failures="${n('fail') - runs.filter(known).length}" errors="${n('error') + n('inconclusive')}" skipped="${n('unsupported') + runs.filter(known).length}" time="${time.toFixed(3)}">\n${cases.join('\n')}\n  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${x(name)}" tests="${reports.length}">\n${suites.join('\n')}\n</testsuites>\n`;
}
