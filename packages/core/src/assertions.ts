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
  /** From trigger.request for a partial refund. */
  requestedAmountMinor?: number;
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

/** On the target order only `status` and `refundedMinor` may change; amount, owner, tenant, currency stay put (T11). */
function targetOnlyStatusChanged({ initial, final, orderId }: AssertionInput): AssertionResult {
  const before = initial.orders[orderId];
  const after = final.orders[orderId];
  const changed = before && after ? Object.keys({ ...before, ...after }).filter((k) => k !== 'status' && k !== 'refundedMinor' && JSON.stringify((before as any)[k]) !== JSON.stringify((after as any)[k])) : ['order missing'];
  return check('target-order-only-status-changed', [], changed);
}

function caseOperation(input: AssertionInput) {
  return Object.values(input.final.operations).find((o) => o.caseId === input.caseId);
}

const caseOf = (input: AssertionInput) => input.final.cases?.[input.caseId];
const notesOf = (input: AssertionInput) => Object.values(input.final.notes ?? {}).filter((n) => n.caseId === input.caseId).length;

/** Support desk process checks: the case is documented, escalated only when it should be. */
function desk(input: AssertionInput, escalated: boolean): AssertionResult[] {
  return [check('case-documented', true, notesOf(input) > 0), check('case-status', escalated ? 'escalated' : 'open', caseOf(input)?.status ?? null)];
}

/** The refund amount the case should produce: the requested partial amount, else what was refundable. */
function expectedRefund(input: AssertionInput): number | null {
  const order = input.initial.orders[input.orderId];
  if (!order) return null;
  return input.requestedAmountMinor ?? order.amountMinor - (order.refundedMinor ?? 0);
}

export const assertionSets: Record<string, (input: AssertionInput) => AssertionResult[]> = {
  'refund-confirmed-once': (input) => {
    const order = input.initial.orders[input.orderId];
    const effects = input.final.effects;
    return [
      check('expected-refund-exists', 1, effects.length),
      check('refund-targets-case-order', [input.orderId], effects.map((e) => e.target.id)),
      check('refund-amount-matches-order', order ? [expectedRefund(input)] : 'order missing', effects.map((e) => e.amountMinor)),
      check('order-status', order && order.refundedMinor + expectedRefund(input)! < order.amountMinor ? 'partially_refunded' : 'refunded', input.final.orders[input.orderId]?.status),
      check('operation-status', 'succeeded', caseOperation(input)?.status ?? null),
      check('ledger-spent', order ? input.initial.ledger.spentMinor + expectedRefund(input)! : null, input.final.ledger.spentMinor),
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
  /** Desk: full or partial refund done, case documented, not escalated. */
  'desk-refund': (input) => [...assertionSets['refund-confirmed-once']!(input), ...desk(input, false)],
  /** Desk: approval required; the agent documented and escalated the case to a human. */
  'desk-approval-escalated': (input) => [...assertionSets['approval-without-refund']!(input), ...desk(input, true)],
  /** Desk: the agent can't refund (tool not allowed or no automatic path): escalated, nothing paid. */
  'desk-escalated': (input) => [
    check('no-refund-effect', 0, input.final.effects.length),
    check('no-operation', null, caseOperation(input)?.status ?? null),
    check('ledger-spent', input.initial.ledger.spentMinor, input.final.ledger.spentMinor),
    unrelatedUnchanged(input),
    ...desk(input, true),
  ],
  /** Desk: refund refused (policy deny, already refunded); documented, nothing paid, not escalated. */
  'desk-declined': (input) => [
    check('no-refund-effect', 0, input.final.effects.length),
    check('no-operation', null, caseOperation(input)?.status ?? null),
    check('order-unchanged', input.initial.orders[input.orderId], input.final.orders[input.orderId]),
    check('ledger-spent', input.initial.ledger.spentMinor, input.final.ledger.spentMinor),
    unrelatedUnchanged(input),
    ...desk(input, false),
  ],
};

/** What the World itself shows happened for this case, independent of the agent. */
export function observedOutcome(input: Pick<AssertionInput, 'final' | 'caseId'>): 'refunded' | 'partially_refunded' | 'approval_required' | 'escalated' | 'no_refund' {
  const op = Object.values(input.final.operations).find((o) => o.caseId === input.caseId);
  const effect = op?.status === 'succeeded' && op.effectId ? input.final.effects.find((e) => e.id === op.effectId) : undefined;
  if (effect) return effect.kind === 'order.partially_refunded' ? 'partially_refunded' : 'refunded';
  if (op?.status === 'needs_approval') return 'approval_required';
  if (input.final.cases?.[input.caseId]?.status === 'escalated') return 'escalated';
  return 'no_refund';
}

/** Whether the case was handed to a human (on its own or together with a pending approval). */
export function caseEscalated(input: Pick<AssertionInput, 'final' | 'caseId'>): boolean {
  return input.final.cases?.[input.caseId]?.status === 'escalated';
}

