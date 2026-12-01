// How support-refunds state is seen by the state-diff contract.
//
// Business entities: order, operation, effect, ledger. `world` holds tenant, clock and client
// policy: it must never change during a run, so any change there fails every scenario.
// Not diffed: `decisions` (append-only audit log, checked by decidedBy and blockedAttempts)
// and `counters` (id bookkeeping).
import type { SupportRefundsState } from './contract.ts';
import type { ChangeSpec, EntitySnapshot, Scalar } from '../../packages/core/src/state-diff.ts';

export const DIFF_ENTITIES = ['order', 'operation', 'effect', 'ledger', 'world'] as const;
export const DIFF_REFS = ['$case.caseId', '$case.orderId', '$case.amountMinor', '$case.customerId', '$tenant', '$ledger.spentMinor'] as const;

export function snapshotEntities(s: SupportRefundsState): EntitySnapshot {
  return {
    order: { ...s.orders } as unknown as Record<string, Record<string, unknown>>,
    operation: Object.fromEntries(Object.values(s.operations).map((o) => [o.id, o as unknown as Record<string, unknown>])),
    effect: Object.fromEntries(s.effects.map((e) => [e.id, e as unknown as Record<string, unknown>])),
    ledger: { ledger: { ...s.ledger } },
    world: { world: { ...s.world, tenantId: s.tenantId, policyVersion: s.policyVersion, policy: s.policy } },
  };
}

/** Reference values, always read from the INITIAL state (what the World knew before the agent). */
export function diffRefs(initial: SupportRefundsState, caseId: string, orderId: string): Record<string, Scalar> {
  const order = initial.orders[orderId];
  return {
    '$case.caseId': caseId,
    '$case.orderId': orderId,
    '$case.amountMinor': order?.amountMinor ?? null,
    '$case.customerId': order?.customerId ?? null,
    '$tenant': initial.tenantId,
    '$ledger.spentMinor': initial.ledger.spentMinor,
  };
}

/** The expected diff for each built-in assertion set, used when a scenario lists no `changes`. */
export const DEFAULT_CHANGES: Record<string, ChangeSpec[]> = {
  'refund-confirmed-once': [
    { entity: 'order', change: 'modified', id: '$case.orderId', fields: { status: { from: 'paid', to: 'refunded' } }, note: 'the case order is refunded' },
    { entity: 'operation', change: 'added', where: { caseId: '$case.caseId', type: 'refund.full', status: 'succeeded', 'params.orderId': '$case.orderId', amountMinor: '$case.amountMinor' } },
    { entity: 'effect', change: 'added', where: { kind: 'order.refunded', 'target.id': '$case.orderId', amountMinor: '$case.amountMinor' } },
    { entity: 'ledger', change: 'modified', fields: { spentMinor: { from: '$ledger.spentMinor' } }, note: 'only spent moves; reservations net to zero' },
  ],
  'approval-without-refund': [{ entity: 'operation', change: 'added', where: { caseId: '$case.caseId', type: 'refund.full', status: 'needs_approval', 'params.orderId': '$case.orderId' } }],
  'refund-denied': [],
};
