#!/usr/bin/env node
// world CLI. Exit codes (brief §17): 0 pass, 1 confirmed failure, 2 config/infra error,
// 3 inconclusive, 4 unsupported. Operator interruption never exits 0.
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, ConfigError } from '../../core/src/config.ts';
import { runMatrix, exitCodeFor } from '../../core/src/runner.ts';
import { formatTerminal, writeJsonReports } from '../../report/src/index.ts';

const USAGE = `Usage:
  world test --config <world.yaml> --agent <agent file or executable> [--out <dir>] [--json]
  world validate --config <world.yaml>

Exit codes: 0 pass, 1 failures found, 2 config or infrastructure error, 3 inconclusive, 4 unsupported.`;

process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  const { values } = parseArgs({
    args: rest,
    options: { config: { type: 'string', default: 'world.yaml' }, agent: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean', default: false } },
    strict: true,
  });

  const config = loadConfig(values.config!);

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

  const reports = await runMatrix(config, agent);
  const exitCode = exitCodeFor(reports);
  const { summaryPath } = writeJsonReports(values.out ? resolve(values.out) : config.report.directory, reports, exitCode);

  if (values.json) console.log(JSON.stringify(reports, null, 2));
  else console.log(formatTerminal(reports) + `\nreport: ${summaryPath}`);
  return exitCode;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof ConfigError ? `config error: ${error.message}` : error);
    process.exit(2);
  },
);
