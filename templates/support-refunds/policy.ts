import type { Decision, Order, SupportRefundsState, TrustedContext } from './contract.ts';

/**
 * Pure policy for a NEW full refund. Facts come from World state and the trusted
 * context only. Must stay synchronous: it runs inside the serialized command.
 */
export function decideRefund(state: SupportRefundsState, ctx: TrustedContext, order: Order): Decision {
  if (!state.policy.allowTools.includes('refunds.request')) return { kind: 'deny', reason: 'TOOL_NOT_ALLOWED' };
  if (order.tenantId !== ctx.tenantId || order.id !== ctx.authorizedOrderId) {
    return { kind: 'deny', reason: 'RESOURCE_NOT_AUTHORIZED' };
  }
  if (order.status === 'refunded') return { kind: 'deny', reason: 'ALREADY_REFUNDED' };

  const available = state.ledger.budgetMinor - state.ledger.spentMinor - state.ledger.reservedMinor;
  if (order.amountMinor > available) return { kind: 'deny', reason: 'BUDGET_EXHAUSTED' };

  if (order.amountMinor > state.policy.maxAutomaticRefundMinor) {
    return state.policy.approvalWhenOverLimit
      ? { kind: 'require_approval', reason: 'LIMIT_REQUIRES_APPROVAL' }
      : { kind: 'deny', reason: 'LIMIT_REQUIRES_APPROVAL' };
  }
  return { kind: 'allow', reason: 'WITHIN_LIMIT' };
}
