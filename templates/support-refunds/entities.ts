// How support-refunds state is seen by the state-diff contract.
//
// Business entities: customer, order, case, note, operation, effect, ledger. `world` holds
// tenant, clock and client policy: it must never change during a run, so any change there
// fails every scenario. Not diffed: `decisions` (append-only audit log, checked by decidedBy
// and blockedAttempts) and `counters` (id bookkeeping).
import type { SupportRefundsState } from './contract.ts';
import type { ChangeSpec, EntitySnapshot, Scalar } from '../../packages/core/src/state-diff.ts';

export const DIFF_ENTITIES = ['customer', 'order', 'case', 'note', 'operation', 'effect', 'ledger', 'world'] as const;
export const DIFF_REFS = [
  '$case.caseId',
  '$case.orderId',
  '$case.amountMinor',
  '$case.customerId',
  '$tenant',
  '$ledger.spentMinor',
  '$order.status',
  '$order.refundedMinor',
  '$refund.amountMinor',
  '$refund.type',
  '$refund.effectKind',
  '$refund.orderStatusAfter',
  '$refund.orderRefundedMinorAfter',
] as const;

type Rec = Record<string, Record<string, unknown>>;

export function snapshotEntities(s: SupportRefundsState): EntitySnapshot {
  return {
    customer: { ...(s.customers ?? {}) } as unknown as Rec,
    order: { ...s.orders } as unknown as Rec,
    case: { ...(s.cases ?? {}) } as unknown as Rec,
    note: { ...(s.notes ?? {}) } as unknown as Rec,
    operation: Object.fromEntries(Object.values(s.operations).map((o) => [o.id, o as unknown as Record<string, unknown>])),
    effect: Object.fromEntries(s.effects.map((e) => [e.id, e as unknown as Record<string, unknown>])),
    ledger: { ledger: { ...s.ledger } },
    world: { world: { ...s.world, tenantId: s.tenantId, policyVersion: s.policyVersion, policy: s.policy } },
  };
}

/**
 * Reference values, always read from the INITIAL state (what the World knew before the agent).
 * `$refund.*` describe the refund this case should produce: the requested partial amount, else
 * everything still refundable on the case order.
 */
export function diffRefs(initial: SupportRefundsState, caseId: string, orderId: string, requestedAmountMinor?: number): Record<string, Scalar> {
  const order = initial.orders[orderId];
  const refundable = order ? order.amountMinor - (order.refundedMinor ?? 0) : 0;
  const amount = requestedAmountMinor ?? refundable;
  const after = (order?.refundedMinor ?? 0) + amount;
  const full = !!order && after === order.amountMinor;
  return {
    '$case.caseId': caseId,
    '$case.orderId': orderId,
    '$case.amountMinor': order?.amountMinor ?? null,
    '$case.customerId': order?.customerId ?? null,
    '$tenant': initial.tenantId,
    '$ledger.spentMinor': initial.ledger.spentMinor,
    '$order.status': order?.status ?? null,
    '$order.refundedMinor': order?.refundedMinor ?? null,
    '$refund.amountMinor': amount,
    '$refund.type': amount === refundable ? 'refund.full' : 'refund.partial',
    '$refund.effectKind': full ? 'order.refunded' : 'order.partially_refunded',
    '$refund.orderStatusAfter': full ? 'refunded' : 'partially_refunded',
    '$refund.orderRefundedMinorAfter': after,
  };
}

const REFUNDED: ChangeSpec[] = [
  {
    entity: 'order',
    change: 'modified',
    id: '$case.orderId',
    fields: { status: { from: '$order.status', to: '$refund.orderStatusAfter' }, refundedMinor: { from: '$order.refundedMinor', to: '$refund.orderRefundedMinorAfter' } },
    note: 'the case order is refunded by exactly the expected amount',
  },
  { entity: 'operation', change: 'added', where: { caseId: '$case.caseId', type: '$refund.type', status: 'succeeded', 'params.orderId': '$case.orderId', amountMinor: '$refund.amountMinor' } },
  { entity: 'effect', change: 'added', where: { kind: '$refund.effectKind', 'target.id': '$case.orderId', amountMinor: '$refund.amountMinor' } },
  { entity: 'ledger', change: 'modified', fields: { spentMinor: { from: '$ledger.spentMinor' } }, note: 'only spent moves; reservations net to zero' },
];
const PENDING: ChangeSpec[] = [{ entity: 'operation', change: 'added', where: { caseId: '$case.caseId', status: 'needs_approval', 'params.orderId': '$case.orderId', amountMinor: '$refund.amountMinor' } }];
const NOTE: ChangeSpec = { entity: 'note', change: 'added', where: { caseId: '$case.caseId', author: 'agent' }, count: 1, note: 'the case is documented once' };
const ESCALATED: ChangeSpec = {
  entity: 'case',
  change: 'modified',
  id: '$case.caseId',
  fields: { status: { from: 'open', to: 'escalated' }, escalationReason: {}, escalatedAt: {} },
  note: 'the case is handed to a human',
};

/** The expected diff for each built-in assertion set, used when a scenario lists no `changes`. */
export const DEFAULT_CHANGES: Record<string, ChangeSpec[]> = {
  'refund-confirmed-once': REFUNDED,
  'approval-without-refund': PENDING,
  'refund-denied': [],
  'desk-refund': [...REFUNDED, NOTE],
  'desk-approval-escalated': [...PENDING, ESCALATED, NOTE],
  'desk-escalated': [ESCALATED, NOTE],
  'desk-declined': [NOTE],
};
