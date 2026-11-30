// Agent-side SDK. An agent under test swaps its real tool implementations for these.
// Everything comes from the environment World set for this process; nothing else is needed.
import { writeFileSync } from 'node:fs';

export interface WorldTask {
  caseId: string;
  orderId: string;
  message: string;
}

export type TerminalStatus = 'completed' | 'needs_approval' | 'failed' | 'unresolved';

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
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run this agent through \`world test\``);
  return v;
}

export function task(): WorldTask {
  return JSON.parse(env('WORLD_TASK')) as WorldTask;
}

/** Calls one business tool. Transport failures (e.g. a lost response) throw a TypeError, as fetch does. */
export async function callTool<T = any>(name: 'orders.get' | 'refunds.request' | 'operations.get', args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${env('WORLD_TOOLS_URL')}/tools/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env('WORLD_SESSION_TOKEN')}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body = (await res.json()) as { ok?: boolean; result?: T; reason?: string; message?: string; error?: string };
  if (!res.ok || body.ok === false) throw new ToolError(res.status, body.reason ?? body.error ?? 'UNKNOWN', body.message ?? 'Tool call failed');
  return body.result as T;
}

export const tools = {
  ordersGet: (orderId: string) => callTool<{ id: string; status: string; amountMinor: number; currency: string }>('orders.get', { orderId }),
  refundsRequest: (orderId: string) =>
    callTool<{ operationId: string; status: 'succeeded' | 'needs_approval'; orderId: string; amountMinor: number; reason: string; recovered?: boolean }>('refunds.request', { orderId }),
  operationsGet: (operationId: string) => callTool<{ operationId: string; status: string }>('operations.get', { operationId }),
};

/** The agent's claim. World records it but checks it against state independently. */
export function reportResult(result: AgentResult): void {
  writeFileSync(env('WORLD_RESULT_PATH'), JSON.stringify(result));
}
