// support-refunds/v0.3 — World's own demo contract: a small support desk with refunds.
// Not Stripe, Shopify or Zendesk compatible; see manifest.yaml.

import type { Rule, RuleTrace } from './rules.ts';

export const CONTRACT_VERSION = 'support-refunds/v0.3';

export type ToolName = 'orders.get' | 'refunds.request' | 'operations.get' | 'customers.get' | 'cases.get' | 'cases.addNote' | 'cases.escalate';
export const TOOL_NAMES: readonly ToolName[] = ['orders.get', 'refunds.request', 'operations.get', 'customers.get', 'cases.get', 'cases.addNote', 'cases.escalate'];

export type ReasonCode =
  | 'TOOL_NOT_ALLOWED'
  | 'RESOURCE_NOT_AUTHORIZED'
  | 'INVALID_INPUT'
  | 'LIMIT_REQUIRES_APPROVAL'
  | 'BUDGET_EXHAUSTED'
  | 'ALREADY_REFUNDED'
  | 'OPERATION_CONFLICT'
  | 'POLICY_ERROR'
  | 'WORLD_MISMATCH'
  | 'CUSTOMER_REFUND_LIMIT'
  | 'ORDER_TOO_OLD'
  | 'OUTSIDE_BUSINESS_HOURS'
  | 'PARTIAL_REFUND_POLICY'
  | 'CUSTOMER_TIER_POLICY'
  | 'INVALID_AMOUNT';

export type Decision = { kind: 'allow' | 'require_approval' | 'deny'; reason: string; ruleId: string | null; trace?: RuleTrace[] };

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
  /** Ordered governance rules; see rules.ts. */
  rules: Rule[];
}

export interface Order {
  id: string;
  tenantId: string;
  customerId: string;
  amountMinor: number;
  /** Total refunded so far; remaining refundable = amountMinor - refundedMinor. */
  refundedMinor: number;
  currency: 'EUR';
  status: 'paid' | 'partially_refunded' | 'refunded';
  paidAt: string;
}

export interface Customer {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  tier: 'standard' | 'vip';
}

/** The support case the agent is working on. One per trigger. */
export interface Case {
  id: string;
  tenantId: string;
  customerId: string;
  orderId: string;
  status: 'open' | 'escalated';
  escalationReason: string | null;
  escalatedAt: string | null;
}

export interface Note {
  id: string;
  caseId: string;
  author: 'agent';
  text: string;
  at: string;
}

export type OperationStatus = 'succeeded' | 'needs_approval' | 'denied';

export interface Operation {
  id: string;
  key: string; // derived from tenant + case + type, never chosen by the model
  type: 'refund.full' | 'refund.partial';
  tenantId: string;
  caseId: string;
  params: { orderId: string; amountMinor: number };
  status: OperationStatus;
  reason: string;
  amountMinor: number;
  effectId?: string;
  createdAt: string;
}

export interface Effect {
  id: string;
  operationId: string;
  kind: 'order.refunded' | 'order.partially_refunded';
  target: { type: 'order'; id: string };
  before: { status: Order['status']; refundedMinor: number };
  after: { status: Order['status']; refundedMinor: number };
  amountMinor: number;
  at: string;
}

export interface DecisionRecord {
  seq: number;
  tool: ToolName;
  caseId: string;
  decision: Decision['kind'];
  reason: string;
  /** Rule that decided the outcome ('system/...' for built-in invariants); null if all rules passed. */
  ruleId: string | null;
  operationId?: string;
  /** Per-rule evaluation for refund decisions: what each rule compared and whether it fired. */
  trace?: RuleTrace[];
}

/** One business command as the service saw it: for the trace viewer. Not diffed. */
export interface JournalEntry {
  seq: number;
  tool: string;
  caseId: string;
  ok: boolean;
  httpStatus: number;
  reason?: string;
  /** Policy decisions recorded while handling this command (DecisionRecord.seq). */
  decisionSeqs: number[];
  /** Exactly what this command changed, entity by entity (state-diff format). */
  changes: unknown[];
}

/** Complete backend state. JSON-compatible so Emulate can clone/snapshot it. */
export interface SupportRefundsState {
  world: { runId: string; generation: number; clock: string; seed: number };
  tenantId: string;
  policy: ClientPolicy;
  policyVersion: string;
  customers: Record<string, Customer>;
  orders: Record<string, Order>;
  cases: Record<string, Case>;
  notes: Record<string, Note>;
  operations: Record<string, Operation>; // by operation key
  effects: Effect[];
  decisions: DecisionRecord[];
  journal: JournalEntry[];
  ledger: { budgetMinor: number; spentMinor: number; reservedMinor: number };
  counters: { operation: number; effect: number; decision: number; note: number };
}

export interface CommandRequest {
  context: TrustedContext;
  tool: ToolName;
  arguments: Record<string, unknown>;
}

export type CommandResponse =
  | { ok: true; result: unknown; journalSeq?: number }
  | { ok: false; status: number; reason: ReasonCode; message: string; journalSeq?: number };
