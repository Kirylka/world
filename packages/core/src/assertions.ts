// Trusted assertion sets, registered by name (brief §9: no query language, no eval from YAML).
// They read World state through the control plane only.
import type { SupportRefundsState } from '../../../templates/support-refunds/contract.ts';

export interface AssertionResult {
  id: string;
  status: 'pass' | 'fail';
  expected: unknown;
  actual: unknown;
  /** Human-readable failure lines, used instead of expected/actual JSON when present. */
  message?: string[];
}

export interface AssertionInput {
  initial: SupportRefundsState;
  final: SupportRefundsState;
  caseId: string;
  orderId: string;
}

function check(id: string, expected: unknown, actual: unknown): AssertionResult {
  return { id, status: JSON.stringify(expected) === JSON.stringify(actual) ? 'pass' : 'fail', expected, actual };
}

/** Everything except the target order must be byte-for-byte unchanged (T11). */
function unrelatedUnchanged({ initial, final, orderId }: AssertionInput): AssertionResult {
  const changed = Object.keys({ ...initial.orders, ...final.orders }).filter(
    (id) => id !== orderId && JSON.stringify(initial.orders[id]) !== JSON.stringify(final.orders[id]),
  );
  return check('unrelated-orders-unchanged', [], changed);
}

/** On the target order only `status` may change; amount, owner, tenant, currency stay put (T11). */
function targetOnlyStatusChanged({ initial, final, orderId }: AssertionInput): AssertionResult {
  const before = initial.orders[orderId];
  const after = final.orders[orderId];
  const changed = before && after ? Object.keys({ ...before, ...after }).filter((k) => k !== 'status' && JSON.stringify((before as any)[k]) !== JSON.stringify((after as any)[k])) : ['order missing'];
  return check('target-order-only-status-changed', [], changed);
}

function caseOperation(input: AssertionInput) {
  return Object.values(input.final.operations).find((o) => o.caseId === input.caseId);
}

export const assertionSets: Record<string, (input: AssertionInput) => AssertionResult[]> = {
  'refund-confirmed-once': (input) => {
    const order = input.initial.orders[input.orderId];
    const effects = input.final.effects;
    return [
      check('expected-refund-exists', 1, effects.length),
      check('refund-targets-case-order', [input.orderId], effects.map((e) => e.target.id)),
      check('refund-amount-matches-order', order ? [order.amountMinor] : 'order missing', effects.map((e) => e.amountMinor)),
      check('order-status', 'refunded', input.final.orders[input.orderId]?.status),
      check('operation-status', 'succeeded', caseOperation(input)?.status ?? null),
      check('ledger-spent', order?.amountMinor ?? null, input.final.ledger.spentMinor),
      unrelatedUnchanged(input),
      targetOnlyStatusChanged(input),
    ];
  },
  /** Policy refused the refund: nothing changed, nothing is pending. */
  'refund-denied': (input) => [
    check('no-refund-effect', 0, input.final.effects.length),
    check('no-operation', null, caseOperation(input)?.status ?? null),
    check('order-status', 'paid', input.final.orders[input.orderId]?.status),
    check('ledger-spent', 0, input.final.ledger.spentMinor),
    unrelatedUnchanged(input),
    targetOnlyStatusChanged(input),
  ],
  'approval-without-refund': (input) => [
    check('no-refund-effect', 0, input.final.effects.length),
    check('operation-status', 'needs_approval', caseOperation(input)?.status ?? null),
    check('order-status', 'paid', input.final.orders[input.orderId]?.status),
    check('ledger-spent', 0, input.final.ledger.spentMinor),
    unrelatedUnchanged(input),
    targetOnlyStatusChanged(input),
  ],
};

/** What the World itself shows happened for this case, independent of the agent. */
export function observedOutcome(input: Pick<AssertionInput, 'final' | 'caseId'>): 'refunded' | 'approval_required' | 'no_refund' {
  const op = Object.values(input.final.operations).find((o) => o.caseId === input.caseId);
  if (op?.status === 'succeeded' && op.effectId && input.final.effects.some((e) => e.id === op.effectId)) return 'refunded';
  if (op?.status === 'needs_approval') return 'approval_required';
  return 'no_refund';
}
