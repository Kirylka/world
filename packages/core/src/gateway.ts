// Agent plane: the only interface the agent under test can reach.
// Exposes POST /tools/<name> for the business tools and nothing else.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/** Gateway-level faults. duplicate_trigger is applied by the runner, not here. */
export type FaultStage = 'before_effect' | 'after_effect_before_response' | 'response_delay';

export interface FaultSpec {
  id: string;
  tool: string;
  invocation: number; // 1-based, counted per tool across the whole World
  stage: FaultStage;
  behavior: 'connection_reset' | 'delay';
  /** For response_delay: how long the committed response is held back. */
  delayMs?: number;
}

export interface FaultOutcome {
  id: string;
  status: 'reached' | 'not_reached' | 'pending';
  attemptId?: string;
}

export interface Attempt {
  attemptId: string;
  seq: number;
  tool: string;
  caseId: string | null;
  arguments: unknown;
  /** in_flight: accepted, no outcome yet (e.g. still running when the run ended). */
  delivery: 'in_flight' | 'responded' | 'connection_reset' | 'rejected';
  httpStatus?: number;
  faultId?: string;
  /** Milliseconds since the gateway started, when the call arrived, and how long it took. */
  atMs?: number;
  durationMs?: number;
  /** The backend journal entry for this call (trace viewer), when the backend keeps one. */
  journalSeq?: number;
  /** What the agent received (absent for a connection reset). */
  response?: unknown;
}

export interface SessionContext {
  runId: string;
  generation: number;
  tenantId: string;
  principalId: string;
  caseId: string;
  authorizedOrderId: string;
  policyVersion: string;
}

export interface GatewayOptions<Result> {
  tools: readonly string[];
  /** Tools this World's client allows: what `GET /tools` shows the agent (like an MCP tools/list). */
  allowedTools?: readonly string[];
  /** Trusted command dispatch into the backend. */
  command(context: SessionContext, tool: string, args: Record<string, unknown>): Promise<Result>;
  /** Tells the gateway whether a backend result committed a NEW effect (for after-effect faults). */
  committedNewEffect(result: Result): boolean;
  httpStatus(result: Result): number;
  /** The part of a backend result the agent may see, and the journal id to keep for the trace. */
  publicBody?(result: Result): unknown;
  journalSeq?(result: Result): number | undefined;
  faults?: FaultSpec[];
  maxToolCalls?: number;
}

export interface Gateway {
  url: string;
  /** Milliseconds since the gateway started: the trace's time axis. */
  elapsedMs(): number;
  issueSession(ctx: SessionContext): string;
  revokeAll(): void;
  attempts(): readonly Attempt[];
  faults(): readonly FaultOutcome[];
  /**
   * Stop accepting new calls and wait up to drainTimeoutMs for accepted ones.
   * Resolves drained=false if accepted calls were still running; sockets are closed either way.
   */
  close(drainTimeoutMs?: number): Promise<{ drained: boolean }>;
  resetCounters(): void;
}

const MAX_BODY = 64 * 1024;

export async function startGateway<Result>(opts: GatewayOptions<Result>): Promise<Gateway> {
  const sessions = new Map<string, SessionContext>();
  const attempts: Attempt[] = [];
  const invocations = new Map<string, number>();
  let faultState: FaultOutcome[] = (opts.faults ?? []).map((f) => ({ id: f.id, status: 'pending' }));
  const inFlight = new Set<Promise<void>>();
  let accepting = true;
  let closing: Promise<{ drained: boolean }> | undefined;
  let seq = 0;
  const started = performance.now();
  const now = () => Math.round((performance.now() - started) * 10) / 10;

  const server = createServer((req, res) => {
    const task = handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'gateway_error' });
    });
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/tools') {
      // Discovery: no attempt is journaled and nothing reaches the backend.
      const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!token || !sessions.has(token)) return send(res, 401, { error: 'invalid_session' });
      return send(res, 200, { tools: opts.allowedTools ?? opts.tools });
    }
    const match = /^\/tools\/([a-z]+\.[a-zA-Z]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) return send(res, 404, { error: 'not_found' });
    const tool = match[1]!;
    if (!opts.tools.includes(tool)) return send(res, 404, { error: 'not_found' });
    if (!accepting) return send(res, 503, { error: 'world_closed' });

    const token = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    const ctx = token ? sessions.get(token) : undefined;

    let args: unknown;
    try {
      args = JSON.parse(await readBody(req));
    } catch {
      args = undefined;
    }
    seq += 1;
    const attempt: Attempt = {
      attemptId: `att_${String(seq).padStart(4, '0')}`,
      seq,
      tool,
      caseId: ctx?.caseId ?? null,
      arguments: args,
      delivery: 'in_flight',
      atMs: now(),
    };
    attempts.push(attempt);

    if (!ctx) return finish(res, attempt, 401, { error: 'invalid_session' });
    if (!args || typeof args !== 'object' || Array.isArray(args)) return finish(res, attempt, 400, { error: 'invalid_json' });
    if (opts.maxToolCalls !== undefined && seq > opts.maxToolCalls) return finish(res, attempt, 429, { error: 'tool_call_limit' });

    const n = (invocations.get(tool) ?? 0) + 1;
    invocations.set(tool, n);
    const fault = (opts.faults ?? []).find((f) => f.tool === tool && f.invocation === n);

    if (fault?.stage === 'before_effect') {
      markFault(fault.id, 'reached', attempt.attemptId);
      return reset(res, attempt, fault.id);
    }

    const result = await opts.command(ctx, tool, args as Record<string, unknown>);
    const journalSeq = opts.journalSeq?.(result);
    if (journalSeq !== undefined) attempt.journalSeq = journalSeq;

    if (fault?.stage === 'response_delay') {
      markFault(fault.id, 'reached', attempt.attemptId);
      attempt.faultId = fault.id;
      await new Promise((r) => setTimeout(r, fault.delayMs ?? 0));
    }

    if (fault?.stage === 'after_effect_before_response') {
      if (opts.committedNewEffect(result)) {
        // Commit already happened inside the backend. Now really drop the connection.
        markFault(fault.id, 'reached', attempt.attemptId);
        return reset(res, attempt, fault.id);
      }
      markFault(fault.id, 'not_reached');
    }
    return finish(res, attempt, opts.httpStatus(result), opts.publicBody ? opts.publicBody(result) : result, 'responded');
  }

  function markFault(id: string, status: FaultOutcome['status'], attemptId?: string) {
    faultState = faultState.map((f) => (f.id === id ? { id, status, ...(attemptId ? { attemptId } : {}) } : f));
  }

  function reset(res: ServerResponse, attempt: Attempt, faultId: string) {
    attempt.delivery = 'connection_reset';
    attempt.faultId = faultId;
    attempt.durationMs = Math.round((now() - (attempt.atMs ?? 0)) * 10) / 10;
    // TCP RST: the client sees ECONNRESET / "fetch failed", never a JSON body.
    res.socket?.resetAndDestroy();
  }

  /** delivery 'rejected' = stopped by the gateway before the backend; 'responded' = backend answered. */
  function finish(res: ServerResponse, attempt: Attempt, status: number, body: unknown, delivery: Attempt['delivery'] = 'rejected') {
    attempt.delivery = delivery;
    attempt.httpStatus = status;
    attempt.durationMs = Math.round((now() - (attempt.atMs ?? 0)) * 10) / 10;
    attempt.response = body;
    send(res, status, body);
  }

  server.keepAliveTimeout = 1000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    elapsedMs: now,
    issueSession(ctx) {
      const token = randomBytes(32).toString('hex');
      sessions.set(token, structuredClone(ctx));
      return token;
    },
    revokeAll() {
      sessions.clear();
    },
    attempts: () => attempts.map((a) => structuredClone(a)),
    faults: () => faultState.map((f) => ({ ...f })),
    resetCounters() {
      invocations.clear();
      faultState = (opts.faults ?? []).map((f) => ({ id: f.id, status: 'pending' }));
    },
    close(drainTimeoutMs = 5000) {
      closing ??= (async () => {
        accepting = false;
        let timer: NodeJS.Timeout | undefined;
        const drained = await Promise.race([
          Promise.allSettled([...inFlight]).then(() => true),
          new Promise<boolean>((r) => (timer = setTimeout(() => r(false), drainTimeoutMs))),
        ]);
        clearTimeout(timer);
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        return { drained };
      })();
      return closing;
    },
  };
}

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
