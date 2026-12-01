#!/usr/bin/env node
// world CLI. Exit codes (brief §17): 0 pass, 1 confirmed failure, 2 config/infra error,
// 3 inconclusive, 4 unsupported. Operator interruption never exits 0.
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, ConfigError, defaultConfigPath } from '../../core/src/config.ts';
import { runMatrix, exitCodeFor } from '../../core/src/runner.ts';
import { formatTerminal, writeReports } from '../../report/src/index.ts';
import { compareBatches, formatComparison, loadBatch } from '../../report/src/compare.ts';
import { renderHtml } from '../../report/src/html.ts';
import { markdownComparison, markdownSummary } from '../../report/src/markdown.ts';
import { junitXml } from '../../report/src/junit.ts';
import { renderTrace, traceFileName } from '../../report/src/trace.ts';
import { explainRefund, findClient, findScenario, formatExplanation, formatRules } from '../../core/src/explain.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const USAGE = `Usage:
  pirx test --config <pirx.yaml> --agent <agent file or executable> [--trials <n>] [--out <dir>] [--json]
  pirx validate --config <pirx.yaml>
  pirx compare --baseline <results dir> --candidate <results dir> [--json | --markdown]
  pirx report <results dir> [--html | --markdown | --junit <file>]
  pirx trace <results dir> [--client <id>] [--scenario <id>]   writes and prints offline trace files
  pirx policy show --config <pirx.yaml> [--client <id>]
  pirx policy explain --config <pirx.yaml> --client <id> --scenario <id>

A results dir is one batch written by \`pirx test\`, or a directory of batches (the newest is used).

Exit codes: 0 pass, 1 failures found, 2 config or infrastructure error, 3 inconclusive, 4 unsupported.`;

process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      config: { type: 'string' },
      agent: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean', default: false },
      html: { type: 'boolean', default: false },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      client: { type: 'string' },
      scenario: { type: 'string' },
      trials: { type: 'string' },
      markdown: { type: 'boolean', default: false },
      junit: { type: 'string' },
    },
    allowPositionals: command === 'report' || command === 'policy' || command === 'trace',
    strict: true,
  });

  if (command === 'compare') {
    if (!values.baseline || !values.candidate) throw new ConfigError('compare needs --baseline and --candidate');
    const cmp = compareBatches(resolve(values.baseline), resolve(values.candidate));
    console.log(values.json ? JSON.stringify(cmp, null, 2) : values.markdown ? markdownComparison(cmp) : formatComparison(cmp));
    return cmp.exitCode;
  }
  if (command === 'report') {
    if (positionals.length !== 1) throw new ConfigError('report needs one results directory');
    const { dir, reports } = loadBatch(resolve(positionals[0]!));
    const exitCode = exitCodeFor(reports);
    if (values.junit) writeFileSync(resolve(values.junit), junitXml(reports));
    if (values.markdown) console.log(markdownSummary(reports));
    else if (values.html) {
      const p = join(dir, 'report.html');
      writeFileSync(p, renderHtml(reports, { title: 'Pirx test report', generatedAt: new Date().toISOString(), exitCode }));
      console.log(p);
    } else console.log(formatTerminal(reports));
    return exitCode;
  }

  if (command === 'trace') {
    if (positionals.length !== 1) throw new ConfigError('trace needs one results directory');
    const { dir, reports } = loadBatch(resolve(positionals[0]!));
    const picked = reports.filter((r) => (!values.client || r.clientId === values.client) && (!values.scenario || r.scenarioId === values.scenario));
    if (picked.length === 0) throw new ConfigError('no run matches --client/--scenario in that batch');
    // Failing runs first: that's usually why you opened a trace.
    picked.sort((a, b) => Number(a.verdict === 'pass') - Number(b.verdict === 'pass'));
    for (const r of picked) {
      const p = join(dir, traceFileName(r));
      writeFileSync(p, renderTrace(r));
      console.log(`${r.verdict.padEnd(12)} ${p}`);
    }
    return 0;
  }

  const config = loadConfig(values.config ?? defaultConfigPath());

  if (command === 'policy') {
    const sub = positionals[0];
    if (sub === 'show') {
      const clients = values.client ? [findClient(config, values.client)] : config.clients;
      console.log(clients.map(formatRules).join('\n\n'));
      return 0;
    }
    if (sub === 'explain') {
      if (!values.client || !values.scenario) throw new ConfigError('policy explain needs --client and --scenario');
      const client = findClient(config, values.client);
      const scenario = findScenario(config, values.scenario);
      const decision = explainRefund(client, scenario);
      console.log(values.json ? JSON.stringify(decision, null, 2) : formatExplanation(client, scenario, decision));
      const expected = scenario.expectations[client.id]?.decidedBy;
      return expected && expected !== decision.ruleId ? 1 : 0;
    }
    throw new ConfigError('usage: pirx policy show|explain ...');
  }

  if (command === 'validate') {
    console.log(`ok: ${config.clients.length} clients, ${config.scenarios.length} scenarios, template ${config.template} on ${config.backend.kind}`);
    return 0;
  }
  if (command !== 'test') {
    console.error(`unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }
  if (!values.agent) throw new ConfigError('--agent is required');
  const agent = resolve(values.agent);
  if (!existsSync(agent)) throw new ConfigError(`agent not found: ${values.agent}`);

  const trials = values.trials === undefined ? undefined : Number(values.trials);
  if (trials !== undefined && !(Number.isInteger(trials) && trials >= 1 && trials <= 100)) throw new ConfigError('--trials must be an integer from 1 to 100');
  const reports = await runMatrix(config, agent, trials === undefined ? {} : { trials });
  const exitCode = exitCodeFor(reports);
  const written = writeReports(values.out ? resolve(values.out) : config.report.directory, reports, exitCode, values.html ? [...config.report.formats, 'html'] : config.report.formats);

  if (values.json) console.log(JSON.stringify(reports, null, 2));
  else console.log(formatTerminal(reports) + `\nreport: ${written.htmlPath ?? written.summaryPath}`);
  return exitCode;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    if (error instanceof ConfigError) console.error(`config error: ${error.message}`);
    else console.error(process.env.PIRX_DEBUG || process.env.WORLD_DEBUG ? error : `error: ${(error as Error)?.message ?? error}`);
    process.exit(2);
  },
);
