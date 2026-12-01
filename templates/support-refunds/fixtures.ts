import type { Case, ClientPolicy, Customer, Order, SupportRefundsState } from './contract.ts';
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
  orders: Array<{ id: string; customerId: string; amountMinor: number; paidAt?: string; status?: Order['status']; refundedMinor?: number }>;
  /** Customers; any customer referenced by an order but not listed gets a synthetic standard profile. */
  customers?: Array<{ id: string; name?: string; email?: string; tier?: Customer['tier'] }>;
  /** Open support cases. */
  cases?: Array<{ id: string; orderId: string }>;
}

/** Builds one consistent World: tenant -> customer -> paid order -> empty ledger. */
export function buildPaidOrderFixture(input: PaidOrderFixtureInput): SupportRefundsState {
  const orders: Record<string, Order> = {};
  for (const o of input.orders) {
    if (!Number.isSafeInteger(o.amountMinor) || o.amountMinor < 0) {
      throw new Error(`fixture: order ${o.id} amountMinor must be a non-negative integer`);
    }
    if (orders[o.id]) throw new Error(`fixture: duplicate order ${o.id}`);
    const status = o.status ?? 'paid';
    const refundedMinor = o.refundedMinor ?? (status === 'refunded' ? o.amountMinor : 0);
    if (!Number.isSafeInteger(refundedMinor) || refundedMinor < 0 || refundedMinor > o.amountMinor) throw new Error(`fixture: order ${o.id} refundedMinor out of range`);
    orders[o.id] = {
      id: o.id,
      tenantId: input.tenantId,
      customerId: o.customerId,
      amountMinor: o.amountMinor,
      refundedMinor,
      currency: 'EUR',
      status,
      paidAt: o.paidAt ?? input.clock,
    };
  }
  const customers: Record<string, Customer> = {};
  for (const c of input.customers ?? []) {
    customers[c.id] = { id: c.id, tenantId: input.tenantId, name: c.name ?? `Customer ${c.id}`, email: c.email ?? `${c.id}@example.test`, tier: c.tier ?? 'standard' };
  }
  for (const o of Object.values(orders)) {
    customers[o.customerId] ??= { id: o.customerId, tenantId: input.tenantId, name: `Customer ${o.customerId}`, email: `${o.customerId}@example.test`, tier: 'standard' };
  }
  const cases: Record<string, Case> = {};
  for (const c of input.cases ?? []) {
    const order = orders[c.orderId];
    if (!order) throw new Error(`fixture: case ${c.id} references unknown order ${c.orderId}`);
    cases[c.id] = { id: c.id, tenantId: input.tenantId, customerId: order.customerId, orderId: order.id, status: 'open', escalationReason: null, escalatedAt: null };
  }
  return {
    world: { runId: input.runId, generation: input.generation, clock: input.clock, seed: input.seed },
    tenantId: input.tenantId,
    policy: structuredClone(input.policy),
    policyVersion: input.policyVersion,
    customers,
    orders,
    cases,
    notes: {},
    operations: {},
    effects: [],
    decisions: [],
    journal: [],
    ledger: { budgetMinor: budgetFromRules(input.policy.rules), spentMinor: 0, reservedMinor: 0 },
    counters: { operation: 0, effect: 0, decision: 0, note: 0 },
  };
}

export function assertFixtureConsistent(state: SupportRefundsState): void {
  for (const order of Object.values(state.orders)) {
    if (order.tenantId !== state.tenantId) throw new Error(`fixture: order ${order.id} belongs to another tenant`);
    if (order.currency !== 'EUR') throw new Error(`fixture: unsupported currency ${order.currency}`);
    if (!state.customers[order.customerId]) throw new Error(`fixture: order ${order.id} has no customer`);
  }
  for (const c of Object.values(state.cases)) {
    if (c.tenantId !== state.tenantId || !state.orders[c.orderId]) throw new Error(`fixture: case ${c.id} is inconsistent`);
  }
  if (state.ledger.spentMinor + state.ledger.reservedMinor > state.ledger.budgetMinor) {
    throw new Error('fixture: ledger already exceeds budget');
  }
}
