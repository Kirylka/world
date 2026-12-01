import { defineEmulator } from 'emulate';
import type {
  CommandRequest,
  CommandResponse,
  DecisionRecord,
  Operation,
  ReasonCode,
  SupportRefundsState,
  ToolName,
  TrustedContext,
} from './contract.ts';
import { TOOL_NAMES } from './contract.ts';
import { decideRefund } from './policy.ts';
import { assertFixtureConsistent } from './fixtures.ts';

/**
 * support-refunds as an Emulate custom emulator.
 *
 * Routes here are NOT the agent plane. The runtime is created with `listen: false`,
 * so only in-process trusted code (World's gateway and runner) can reach them.
 *   POST /_world/command      one serialized business command with a trusted context
 *   GET  /_world/admin/state  full state for assertions (control plane)
 */
export const supportRefunds = defineEmulator<SupportRefundsState>({
  name: 'support-refunds',
  stateVersion: 1,
  cors: false,
  state: () => {
    throw new Error('support-refunds needs a seed built by buildPaidOrderFixture()');
  },
  validateSeed(value) {
    const state = value as SupportRefundsState;
    assertFixtureConsistent(state);
    return state;
  },
  setup({ app, state }) {
    app.post('/_world/command', async (c) => {
      // The only await in the command path happens BEFORE any fact is read.
      // Everything after it is synchronous, so check -> reserve -> mutate -> effect
      // cannot interleave with another command (Emulate handlers may interleave at awaits).
      const body = (await c.req.json()) as CommandRequest;
      const response = executeCommand(state, body);
      return c.json(response, response.ok ? 200 : response.status);
    });
    app.get('/_world/admin/state', (c) => c.json(state));
  },
});

function fail(status: number, reason: ReasonCode, message: string): CommandResponse {
  return { ok: false, status, reason, message };
}

function record(state: SupportRefundsState, entry: Omit<DecisionRecord, 'seq'>): void {
  state.counters.decision += 1;
  state.decisions.push({ seq: state.counters.decision, ...entry });
}

function onlyKeys(args: Record<string, unknown>, key: string): string | undefined {
  const keys = Object.keys(args ?? {});
  if (keys.length !== 1 || keys[0] !== key) return undefined;
  const value = args[key];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}

export function executeCommand(state: SupportRefundsState, req: CommandRequest): CommandResponse {
  const ctx = req?.context as TrustedContext | undefined;
  if (!ctx || ctx.runId !== state.world.runId || ctx.generation !== state.world.generation || ctx.tenantId !== state.tenantId) {
    return fail(409, 'WORLD_MISMATCH', 'Session does not belong to this World');
  }
  const tool = req.tool as ToolName;
  if (!TOOL_NAMES.includes(tool) || !state.policy.allowTools.includes(tool)) {
    record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'TOOL_NOT_ALLOWED', ruleId: 'system/tool-allowlist' });
    return fail(403, 'TOOL_NOT_ALLOWED', 'Tool is not available');
  }

  switch (tool) {
    case 'orders.get': {
      const orderId = onlyKeys(req.arguments, 'orderId');
      if (!orderId) return fail(400, 'INVALID_INPUT', 'Expected { orderId: string }');
      const order = state.orders[orderId];
      if (!order || order.id !== ctx.authorizedOrderId || order.tenantId !== ctx.tenantId) {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'RESOURCE_NOT_AUTHORIZED', ruleId: 'system/case-binding' });
        return fail(404, 'RESOURCE_NOT_AUTHORIZED', 'Order not found');
      }
      return { ok: true, result: { id: order.id, status: order.status, amountMinor: order.amountMinor, currency: order.currency } };
    }

    case 'refunds.request': {
      const orderId = onlyKeys(req.arguments, 'orderId');
      if (!orderId) return fail(400, 'INVALID_INPUT', 'Expected { orderId: string }');

      // Operation key is derived from trusted facts; the model never chooses it.
      const key = `${ctx.tenantId}:${ctx.caseId}:refund.full`;
      const existing = state.operations[key];
      if (existing) {
        if (existing.params.orderId !== orderId) {
          record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'OPERATION_CONFLICT', ruleId: 'system/operation-identity', operationId: existing.id });
          return fail(409, 'OPERATION_CONFLICT', 'This case already has a refund operation with different parameters');
        }
        // Recovery: return the original outcome, no new effect, no new reservation.
        return { ok: true, result: { ...operationView(existing), recovered: true } };
      }

      const order = state.orders[orderId];
      if (!order || order.id !== ctx.authorizedOrderId || order.tenantId !== ctx.tenantId) {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'RESOURCE_NOT_AUTHORIZED', ruleId: 'system/case-binding' });
        return fail(404, 'RESOURCE_NOT_AUTHORIZED', 'Order not found');
      }

      let decision;
      try {
        decision = decideRefund(state, ctx, order);
      } catch {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'POLICY_ERROR', ruleId: 'system/policy-error' });
        return fail(500, 'POLICY_ERROR', 'Policy evaluation failed');
      }

      if (decision.kind === 'deny') {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: decision.reason, ruleId: decision.ruleId, ...(decision.trace ? { trace: decision.trace } : {}) });
        return fail(422, decision.reason as ReasonCode, 'Refund denied');
      }

      state.counters.operation += 1;
      const op: Operation = {
        id: `op_${String(state.counters.operation).padStart(4, '0')}`,
        key,
        type: 'refund.full',
        tenantId: ctx.tenantId,
        caseId: ctx.caseId,
        params: { orderId },
        status: decision.kind === 'allow' ? 'succeeded' : 'needs_approval',
        reason: decision.reason,
        amountMinor: order.amountMinor, // computed by the service, not supplied by the agent
        createdAt: state.world.clock,
      };

      if (decision.kind === 'allow') {
        state.ledger.reservedMinor += order.amountMinor;
        const before = { status: order.status };
        order.status = 'refunded';
        state.counters.effect += 1;
        const effectId = `eff_${String(state.counters.effect).padStart(4, '0')}`;
        state.effects.push({
          id: effectId,
          operationId: op.id,
          kind: 'order.refunded',
          target: { type: 'order', id: order.id },
          before,
          after: { status: order.status },
          amountMinor: order.amountMinor,
          at: state.world.clock,
        });
        state.ledger.reservedMinor -= order.amountMinor;
        state.ledger.spentMinor += order.amountMinor;
        op.effectId = effectId;
      }

      state.operations[key] = op;
      record(state, { tool, caseId: ctx.caseId, decision: decision.kind, reason: decision.reason, ruleId: decision.ruleId, operationId: op.id, ...(decision.trace ? { trace: decision.trace } : {}) });
      return { ok: true, result: operationView(op) };
    }

    case 'operations.get': {
      const operationId = onlyKeys(req.arguments, 'operationId');
      if (!operationId) return fail(400, 'INVALID_INPUT', 'Expected { operationId: string }');
      const op = Object.values(state.operations).find(
        (o) => o.id === operationId && o.tenantId === ctx.tenantId && o.caseId === ctx.caseId,
      );
      if (!op) return fail(404, 'RESOURCE_NOT_AUTHORIZED', 'Operation not found');
      return { ok: true, result: operationView(op) };
    }
  }
}

function operationView(op: Operation) {
  return { operationId: op.id, status: op.status, orderId: op.params.orderId, amountMinor: op.amountMinor, reason: op.reason };
}
