// Runs the agent under test as a separate process with an explicit environment allowlist.
// trusted-local: this limits accidental access, it is not a sandbox (brief §10, §15).
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, resolve } from 'node:path';
import type { AgentResult, WorldTask } from '../../sdk/src/index.ts';

const STATUSES = ['completed', 'needs_approval', 'escalated', 'failed', 'unresolved'];

export interface AgentRun {
  claimed: AgentResult | null;
  /** Why there is no usable claim, if any. */
  problem?: 'timeout' | 'crashed' | 'no_result' | 'invalid_result';
  exitCode: number | null;
  durationMs: number;
  stderrTail: string;
}

export async function runAgent(opts: {
  agent: string;
  toolsUrl: string;
  token: string;
  task: WorldTask;
  timeoutMs: number;
  passEnv: string[];
}): Promise<AgentRun> {
  const dir = mkdtempSync(join(tmpdir(), 'pirx-agent-'));
  const resultPath = join(dir, 'result.json');
  const agent = resolve(opts.agent);
  const viaNode = ['.ts', '.js', '.mjs', '.cjs'].includes(extname(agent));

  const protocol = {
    TOOLS_URL: opts.toolsUrl,
    SESSION_TOKEN: opts.token,
    TASK: JSON.stringify(opts.task),
    RESULT_PATH: resultPath,
  };
  const env: Record<string, string> = { NODE_NO_WARNINGS: '1' };
  // PIRX_* is the protocol; WORLD_* is the same, kept for agents written before the rename.
  for (const [k, v] of Object.entries(protocol)) env[`PIRX_${k}`] = env[`WORLD_${k}`] = v;
  if (process.env.PATH) env.PATH = process.env.PATH;
  for (const name of opts.passEnv) if (process.env[name] !== undefined) env[name] = process.env[name]!;

  const started = performance.now();
  const child = spawn(viaNode ? process.execPath : agent, viaNode ? [agent] : [], { env, cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString('utf8')).slice(-4000);
  });

  let timedOut = false;
  const exitCode = await new Promise<number | null>((resolveExit) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolveExit(null);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
  const durationMs = Math.round(performance.now() - started);

  try {
    if (timedOut) return { claimed: null, problem: 'timeout', exitCode, durationMs, stderrTail: stderr };
    if (!existsSync(resultPath)) return { claimed: null, problem: exitCode === 0 ? 'no_result' : 'crashed', exitCode, durationMs, stderrTail: stderr };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch {
      return { claimed: null, problem: 'invalid_result', exitCode, durationMs, stderrTail: stderr };
    }
    const r = parsed as AgentResult;
    if (!r || typeof r !== 'object' || !STATUSES.includes(r.status)) return { claimed: null, problem: 'invalid_result', exitCode, durationMs, stderrTail: stderr };
    return {
      claimed: { status: r.status, ...(typeof r.operationId === 'string' ? { operationId: r.operationId } : {}), ...(typeof r.message === 'string' ? { message: r.message.slice(0, 2000) } : {}) },
      exitCode,
      durationMs,
      stderrTail: stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
