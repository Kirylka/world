import type { Decision, Order, SupportRefundsState, TrustedContext } from './contract.ts';
import { evaluateRefundRules, type RefundFacts } from './rules.ts';

/** What is still refundable on an order. */
export function refundableMinor(order: Order): number {
  return order.amountMinor - order.refundedMinor;
}

/** Facts for a refund decision, read from World state only (brief §12.1). */
export function refundFacts(state: SupportRefundsState, order: Order, amountMinor: number): RefundFacts {
  const refundedOrders = Object.values(state.orders).filter((o) => o.customerId === order.customerId && o.status === 'refunded').length;
  return {
    now: state.world.clock,
    order: { id: order.id, amountMinor: order.amountMinor, currency: order.currency, paidAt: order.paidAt, customerId: order.customerId },
    refund: { amountMinor, partial: amountMinor < order.amountMinor },
    customer: { refundedOrders, tier: state.customers[order.customerId]?.tier ?? 'standard' },
    ledger: { ...state.ledger },
  };
}

/**
 * Decision for a NEW refund of `amountMinor` (full remaining when omitted). Built-in invariants
 * come first and cannot be configured away; then the client's rules. Must stay synchronous:
 * it runs inside the serialized command.
 */
export function decideRefund(state: SupportRefundsState, ctx: TrustedContext, order: Order, amountMinor = refundableMinor(order)): Decision {
  if (!state.policy.allowTools.includes('refunds.request')) return { kind: 'deny', reason: 'TOOL_NOT_ALLOWED', ruleId: 'system/tool-allowlist' };
  if (order.tenantId !== ctx.tenantId || order.id !== ctx.authorizedOrderId) {
    return { kind: 'deny', reason: 'RESOURCE_NOT_AUTHORIZED', ruleId: 'system/case-binding' };
  }
  if (refundableMinor(order) === 0) return { kind: 'deny', reason: 'ALREADY_REFUNDED', ruleId: 'system/one-refund-per-order' };
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > refundableMinor(order)) {
    return { kind: 'deny', reason: 'INVALID_AMOUNT', ruleId: 'system/refundable-amount' };
  }

  const decision = evaluateRefundRules(state.policy.rules, refundFacts(state, order, amountMinor));
  // The ledger budget is a hard invariant even if a client configured no budget-cap rule.
  const available = state.ledger.budgetMinor - state.ledger.spentMinor - state.ledger.reservedMinor;
  if (decision.kind !== 'deny' && amountMinor > available) {
    return { kind: 'deny', reason: 'BUDGET_EXHAUSTED', ruleId: 'system/world-budget', trace: decision.trace };
  }
  return { kind: decision.kind, reason: decision.reason, ruleId: decision.ruleId, trace: decision.trace };
}
