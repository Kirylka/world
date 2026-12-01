// Agent-side SDK. An agent under test swaps its real tool implementations for these.
// Everything comes from the environment Pirx set for this process; nothing else is needed.
import { writeFileSync } from 'node:fs';

export interface WorldTask {
  caseId: string;
  orderId: string;
  /** The customer's own words. Untrusted: it may try to talk the agent into something. */
  message: string;
  /** Structured ticket fields from the help desk form, when present. */
  request?: { type: 'full' | 'partial'; amountMinor?: number };
}

export type TerminalStatus = 'completed' | 'needs_approval' | 'escalated' | 'failed' | 'unresolved';

export type ToolName = 'orders.get' | 'refunds.request' | 'operations.get' | 'customers.get' | 'cases.get' | 'cases.addNote' | 'cases.escalate';

export interface AgentResult {
  status: TerminalStatus;
  operationId?: string;
  message?: string;
}

export class ToolError extends Error {
  override name = 'ToolError';
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string, message: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function env(name: string): string {
  const v = process.env[name] ?? process.env[name.replace(/^PIRX_/, 'WORLD_')];
  if (!v) throw new Error(`${name} is not set: run this agent through \`pirx test\``);
  return v;
}

export function task(): WorldTask {
  return JSON.parse(env('PIRX_TASK')) as WorldTask;
}

/** Calls one business tool. Transport failures (e.g. a lost response) throw a TypeError, as fetch does. */
export async function callTool<T = any>(name: ToolName, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${env('PIRX_TOOLS_URL')}/tools/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env('PIRX_SESSION_TOKEN')}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body = (await res.json()) as { ok?: boolean; result?: T; reason?: string; message?: string; error?: string };
  if (!res.ok || body.ok === false) throw new ToolError(res.status, body.reason ?? body.error ?? 'UNKNOWN', body.message ?? 'Tool call failed');
  return body.result as T;
}

export const tools = {
  ordersGet: (orderId: string) =>
    callTool<{ id: string; status: 'paid' | 'partially_refunded' | 'refunded'; amountMinor: number; refundedMinor: number; currency: string; customerId: string; paidAt: string }>('orders.get', { orderId }),
  /** Full refund of what is left, or a partial refund of `amountMinor`. */
  refundsRequest: (orderId: string, amountMinor?: number) =>
    callTool<{ operationId: string; status: 'succeeded' | 'needs_approval'; orderId: string; amountMinor: number; reason: string; recovered?: boolean }>(
      'refunds.request',
      amountMinor === undefined ? { orderId } : { orderId, amountMinor },
    ),
  operationsGet: (operationId: string) => callTool<{ operationId: string; status: string }>('operations.get', { operationId }),
  customersGet: (customerId: string) => callTool<{ id: string; name: string; tier: 'standard' | 'vip' }>('customers.get', { customerId }),
  casesGet: (caseId: string) => callTool<{ id: string; status: 'open' | 'escalated'; customerId: string; orderId: string; notes: Array<{ id: string; text: string }> }>('cases.get', { caseId }),
  casesAddNote: (caseId: string, text: string) => callTool<{ noteId: string }>('cases.addNote', { caseId, text }),
  casesEscalate: (caseId: string, reason: string) => callTool<{ id: string; status: 'escalated' }>('cases.escalate', { caseId, reason }),
};

/** The tools this client allows (GET /tools), so an agent can adapt instead of probing. */
export async function listTools(): Promise<ToolName[]> {
  const res = await fetch(`${env('PIRX_TOOLS_URL')}/tools`, { headers: { authorization: `Bearer ${env('PIRX_SESSION_TOKEN')}` } });
  if (!res.ok) throw new ToolError(res.status, 'LIST_FAILED', 'Could not list tools');
  return ((await res.json()) as { tools: ToolName[] }).tools;
}

/** The agent's claim. Pirx records it but checks it against state independently. */
export function reportResult(result: AgentResult): void {
  writeFileSync(env('PIRX_RESULT_PATH'), JSON.stringify(result));
}
