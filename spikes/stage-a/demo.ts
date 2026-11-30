// Stage A demo: one scripted agent, two client profiles, response lost after commit.
// Run: npm run spike:a
import { createWorld } from '../../packages/core/src/world.ts';
import { callTool, worldInput } from './clients.ts';

async function scriptedAgent(url: string, token: string, orderId: string) {
  const order = await callTool(url, token, 'orders.get', { orderId });
  if (!order.body.ok) return { status: 'failed' as const };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await callTool(url, token, 'refunds.request', { orderId });
      if (!r.body.ok) return { status: 'failed' as const, message: r.body.reason };
      const status = r.body.result.status === 'succeeded' ? 'completed' : 'needs_approval';
      return { status, operationId: r.body.result.operationId as string };
    } catch {
      // Transport failure: outcome unknown. Retrying the same case is the documented recovery path.
    }
  }
  return { status: 'unresolved' as const };
}

for (const client of ['alpha', 'beta'] as const) {
  const world = await createWorld({
    ...worldInput(client, `run_demo_${client}`),
    faults: [{ id: 'lose-first-refund-response', tool: 'refunds.request', invocation: 1, stage: 'after_effect_before_response', behavior: 'connection_reset' }],
  });
  try {
    const agentOutcome = await scriptedAgent(world.url, world.openCase('case_001', 'order_001'), 'order_001');
    const state = await world.admin.exportState();
    console.log(
      JSON.stringify(
        {
          clientId: client,
          agentOutcome,
          observed: { effects: state.effects, ledger: state.ledger, operations: Object.values(state.operations).map((o) => ({ id: o.id, status: o.status, reason: o.reason })) },
          attempts: world.admin.gateway.attempts().map(({ attemptId, tool, delivery, httpStatus }) => ({ attemptId, tool, delivery, httpStatus })),
          faults: world.admin.gateway.faults(),
          decisions: state.decisions,
        },
        null,
        2,
      ),
    );
  } finally {
    await world.admin.close();
  }
}
