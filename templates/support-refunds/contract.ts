// support-refunds/v0.1 — World's own demo contract.
// Not Stripe, Shopify or Zendesk compatible; see manifest.yaml.

export const CONTRACT_VERSION = 'support-refunds/v0.1';

export type ToolName = 'orders.get' | 'refunds.request' | 'operations.get';
export const TOOL_NAMES: readonly ToolName[] = ['orders.get', 'refunds.request', 'operations.get'];

export type ReasonCode =
  | 'TOOL_NOT_ALLOWED'
  | 'RESOURCE_NOT_AUTHORIZED'
  | 'INVALID_INPUT'
  | 'LIMIT_REQUIRES_APPROVAL'
  | 'BUDGET_EXHAUSTED'
  | 'ALREADY_REFUNDED'
  | 'OPERATION_CONFLICT'
  | 'POLICY_ERROR'
  | 'WORLD_MISMATCH';

export type Decision =
  | { kind: 'allow'; reason: 'WITHIN_LIMIT' }
  | { kind: 'deny'; reason: ReasonCode }
  | { kind: 'require_approval'; reason: 'LIMIT_REQUIRES_APPROVAL' };

/** Built by trusted code (runner/gateway). Never read from tool arguments. */
export interface TrustedContext {
  runId: string;
  generation: number;
  tenantId: string;
  principalId: string;
  caseId: string;
  authorizedOrderId: string;
  policyVersion: string;
}

export interface ClientPolicy {
  allowTools: ToolName[];
  maxAutomaticRefundMinor: number;
  worldRefundBudgetMinor: number;
  approvalWhenOverLimit: boolean;
}

export interface Order {
  id: string;
  tenantId: string;
  customerId: string;
  amountMinor: number;
  currency: 'EUR';
  status: 'paid' | 'refunded';
}

export type OperationStatus = 'succeeded' | 'needs_approval' | 'denied';

export interface Operation {
  id: string;
  key: string; // derived from tenant + case + type, never chosen by the model
  type: 'refund.full';
  tenantId: string;
  caseId: string;
  params: { orderId: string };
  status: OperationStatus;
  reason: string;
  amountMinor: number;
  effectId?: string;
  createdAt: string;
}

export interface Effect {
  id: string;
  operationId: string;
  kind: 'order.refunded';
  target: { type: 'order'; id: string };
  before: { status: Order['status'] };
  after: { status: Order['status'] };
  amountMinor: number;
  at: string;
}

export interface DecisionRecord {
  seq: number;
  tool: ToolName;
  caseId: string;
  decision: Decision['kind'];
  reason: string;
  operationId?: string;
}

/** Complete backend state. JSON-compatible so Emulate can clone/snapshot it. */
export interface SupportRefundsState {
  world: { runId: string; generation: number; clock: string; seed: number };
  tenantId: string;
  policy: ClientPolicy;
  policyVersion: string;
  orders: Record<string, Order>;
  operations: Record<string, Operation>; // by operation key
  effects: Effect[];
  decisions: DecisionRecord[];
  ledger: { budgetMinor: number; spentMinor: number; reservedMinor: number };
  counters: { operation: number; effect: number; decision: number };
}

export interface CommandRequest {
  context: TrustedContext;
  tool: ToolName;
  arguments: Record<string, unknown>;
}

export type CommandResponse =
  | { ok: true; result: unknown }
  | { ok: false; status: number; reason: ReasonCode; message: string };
