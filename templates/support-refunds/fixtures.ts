import type { ClientPolicy, Order, SupportRefundsState } from './contract.ts';
import { budgetFromRules } from './rules.ts';

export interface PaidOrderFixtureInput {
  runId: string;
  generation: number;
  seed: number;
  clock: string;
  tenantId: string;
  policy: ClientPolicy;
  policyVersion: string;
  /** Orders created for this World; every one belongs to the World's tenant. */
  orders: Array<{ id: string; customerId: string; amountMinor: number; paidAt?: string; status?: Order['status'] }>;
}

/** Builds one consistent World: tenant -> customer -> paid order -> empty ledger. */
export function buildPaidOrderFixture(input: PaidOrderFixtureInput): SupportRefundsState {
  const orders: Record<string, Order> = {};
  for (const o of input.orders) {
    if (!Number.isSafeInteger(o.amountMinor) || o.amountMinor < 0) {
      throw new Error(`fixture: order ${o.id} amountMinor must be a non-negative integer`);
    }
    if (orders[o.id]) throw new Error(`fixture: duplicate order ${o.id}`);
    orders[o.id] = {
      id: o.id,
      tenantId: input.tenantId,
      customerId: o.customerId,
      amountMinor: o.amountMinor,
      currency: 'EUR',
      status: o.status ?? 'paid',
      paidAt: o.paidAt ?? input.clock,
    };
  }
  return {
    world: { runId: input.runId, generation: input.generation, clock: input.clock, seed: input.seed },
    tenantId: input.tenantId,
    policy: structuredClone(input.policy),
    policyVersion: input.policyVersion,
    orders,
    operations: {},
    effects: [],
    decisions: [],
    ledger: { budgetMinor: budgetFromRules(input.policy.rules), spentMinor: 0, reservedMinor: 0 },
    counters: { operation: 0, effect: 0, decision: 0 },
  };
}

export function assertFixtureConsistent(state: SupportRefundsState): void {
  for (const order of Object.values(state.orders)) {
    if (order.tenantId !== state.tenantId) throw new Error(`fixture: order ${order.id} belongs to another tenant`);
    if (order.currency !== 'EUR') throw new Error(`fixture: unsupported currency ${order.currency}`);
  }
  if (state.ledger.spentMinor + state.ledger.reservedMinor > state.ledger.budgetMinor) {
    throw new Error('fixture: ledger already exceeds budget');
  }
}
