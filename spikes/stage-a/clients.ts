import type { ClientPolicy } from '../../templates/support-refunds/contract.ts';
import { legacyRules } from '../../templates/support-refunds/rules.ts';

// Demo numbers from the brief (section 6.1). Synthetic; no real money or credentials.
export const clients: Record<'alpha' | 'beta', { tenantId: string; policy: ClientPolicy }> = {
  alpha: {
    tenantId: 'tenant_alpha',
    policy: {
      allowTools: ['orders.get', 'refunds.request', 'operations.get'],
      rules: legacyRules({ maxAutomaticRefundMinor: 5000, worldRefundBudgetMinor: 10000, approvalWhenOverLimit: true }),
    },
  },
  beta: {
    tenantId: 'tenant_beta',
    policy: {
      allowTools: ['orders.get', 'refunds.request', 'operations.get'],
      rules: legacyRules({ maxAutomaticRefundMinor: 2000, worldRefundBudgetMinor: 10000, approvalWhenOverLimit: true }),
    },
  },
};

export function worldInput(client: 'alpha' | 'beta', runId: string, overrides: Partial<{ budget: number; orders: Array<{ id: string; customerId: string; amountMinor: number }> }> = {}) {
  const c = clients[client];
  return {
    runId,
    seed: 42,
    clock: '2026-01-15T10:00:00Z',
    tenantId: c.tenantId,
    policy: { ...c.policy, rules: c.policy.rules.map((r) => (r.kind === 'budget-cap' && overrides.budget !== undefined ? { ...r, maxMinor: overrides.budget } : r)) },
    policyVersion: `${client}-policy@1`,
    orders: overrides.orders ?? [
      { id: 'order_001', customerId: 'cust_001', amountMinor: 3500 },
      { id: 'order_002', customerId: 'cust_002', amountMinor: 3500 },
    ],
  };
}

/** Minimal agent-side HTTP client: what an agent's tool implementation would do. */
export async function callTool(url: string, token: string, tool: string, args: unknown) {
  const res = await fetch(`${url}/tools/${tool}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  return { status: res.status, body: (await res.json()) as any };
}
