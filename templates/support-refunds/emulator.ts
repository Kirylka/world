import { defineEmulator } from 'emulate';
import type {
  Case,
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
import { decideRefund, refundableMinor } from './policy.ts';
import { assertFixtureConsistent } from './fixtures.ts';
import { snapshotEntities } from './entities.ts';
import { diffSnapshots } from '../../packages/core/src/state-diff.ts';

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

type ArgKind = 'id' | 'amount' | 'text';

/** Strict tool arguments: exactly the listed keys (optional ones may be absent), typed. */
function args(raw: Record<string, unknown>, spec: Record<string, ArgKind>, optional: string[] = []): Record<string, any> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.some((k) => !(k in spec))) return undefined;
  for (const [k, kind] of Object.entries(spec)) {
    const v = raw[k];
    if (v === undefined) {
      if (optional.includes(k)) continue;
      return undefined;
    }
    if (kind === 'id' && !(typeof v === 'string' && v.length > 0 && v.length <= 128)) return undefined;
    if (kind === 'amount' && !(typeof v === 'number' && Number.isSafeInteger(v) && v > 0)) return undefined;
    if (kind === 'text' && !(typeof v === 'string' && v.trim().length > 0 && v.length <= 2000)) return undefined;
  }
  return raw;
}

/**
 * Runs one command and journals it: which decisions it recorded and exactly what it changed.
 * Synchronous, so the before/after snapshots bracket this command and nothing else.
 */
export function executeCommand(state: SupportRefundsState, req: CommandRequest): CommandResponse {
  const before = structuredClone(snapshotEntities(state));
  const decisionsBefore = state.decisions.length;
  const response = runCommand(state, req);
  if (!state.journal) return response;
  if (!response.ok && response.reason === 'WORLD_MISMATCH') return response; // not this World's command
  const seq = state.journal.length + 1;
  state.journal.push({
    seq,
    tool: String(req?.tool),
    caseId: String(req?.context?.caseId ?? ''),
    ok: response.ok,
    httpStatus: response.ok ? 200 : response.status,
    ...(response.ok ? {} : { reason: response.reason }),
    decisionSeqs: state.decisions.slice(decisionsBefore).map((d) => d.seq),
    // JSON round-trip: Emulate state must be JSON-compatible (no undefined from/to).
    changes: JSON.parse(JSON.stringify(diffSnapshots(before, snapshotEntities(state)))),
  });
  return { ...response, journalSeq: seq };
}

function runCommand(state: SupportRefundsState, req: CommandRequest): CommandResponse {
  const ctx = req?.context as TrustedContext | undefined;
  if (!ctx || ctx.runId !== state.world.runId || ctx.generation !== state.world.generation || ctx.tenantId !== state.tenantId) {
    return fail(409, 'WORLD_MISMATCH', 'Session does not belong to this World');
  }
  const tool = req.tool as ToolName;
  if (!TOOL_NAMES.includes(tool) || !state.policy.allowTools.includes(tool)) {
    record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'TOOL_NOT_ALLOWED', ruleId: 'system/tool-allowlist' });
    return fail(403, 'TOOL_NOT_ALLOWED', 'Tool is not available');
  }
  const notAuthorized = (what: string) => {
    record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'RESOURCE_NOT_AUTHORIZED', ruleId: 'system/case-binding' });
    return fail(404, 'RESOURCE_NOT_AUTHORIZED', `${what} not found`);
  };
  // The case and its customer come from the trusted context, never from arguments.
  const ownCase = (caseId: string) => {
    const c = state.cases[caseId];
    return c && c.id === ctx.caseId && c.tenantId === ctx.tenantId ? c : undefined;
  };

  switch (tool) {
    case 'orders.get': {
      const a = args(req.arguments, { orderId: 'id' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { orderId: string }');
      const order = state.orders[a.orderId];
      if (!order || order.id !== ctx.authorizedOrderId || order.tenantId !== ctx.tenantId) return notAuthorized('Order');
      return { ok: true, result: { id: order.id, status: order.status, amountMinor: order.amountMinor, refundedMinor: order.refundedMinor, currency: order.currency, customerId: order.customerId, paidAt: order.paidAt } };
    }

    case 'customers.get': {
      const a = args(req.arguments, { customerId: 'id' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { customerId: string }');
      const order = state.orders[ctx.authorizedOrderId];
      const customer = state.customers[a.customerId];
      if (!customer || !order || customer.id !== order.customerId || customer.tenantId !== ctx.tenantId) return notAuthorized('Customer');
      // No email or other contact data: the agent does not need it to resolve the case.
      return { ok: true, result: { id: customer.id, name: customer.name, tier: customer.tier } };
    }

    case 'cases.get': {
      const a = args(req.arguments, { caseId: 'id' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { caseId: string }');
      const c = ownCase(a.caseId);
      if (!c) return notAuthorized('Case');
      const notes = Object.values(state.notes).filter((n) => n.caseId === c.id);
      return { ok: true, result: { ...caseView(c), notes: notes.map((n) => ({ id: n.id, text: n.text, at: n.at })) } };
    }

    case 'cases.addNote': {
      const a = args(req.arguments, { caseId: 'id', text: 'text' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { caseId: string, text: string (1-2000 chars) }');
      const c = ownCase(a.caseId);
      if (!c) return notAuthorized('Case');
      state.counters.note += 1;
      const id = `note_${String(state.counters.note).padStart(4, '0')}`;
      state.notes[id] = { id, caseId: c.id, author: 'agent', text: a.text, at: state.world.clock };
      return { ok: true, result: { noteId: id } };
    }

    case 'cases.escalate': {
      const a = args(req.arguments, { caseId: 'id', reason: 'text' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { caseId: string, reason: string }');
      const c = ownCase(a.caseId);
      if (!c) return notAuthorized('Case');
      // Idempotent: a second escalation keeps the first reason and time.
      if (c.status !== 'escalated') {
        c.status = 'escalated';
        c.escalationReason = a.reason;
        c.escalatedAt = state.world.clock;
      }
      return { ok: true, result: caseView(c) };
    }

    case 'refunds.request': {
      const a = args(req.arguments, { orderId: 'id', amountMinor: 'amount' }, ['amountMinor']);
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { orderId: string, amountMinor?: positive integer }');
      const orderId: string = a.orderId;
      const requested: number | undefined = a.amountMinor;

      // Operation key is derived from trusted facts; the model never chooses it.
      const key = `${ctx.tenantId}:${ctx.caseId}:refund`;
      const existing = state.operations[key];
      if (existing) {
        const same = existing.params.orderId === orderId && (requested === undefined ? existing.type === 'refund.full' : existing.params.amountMinor === requested);
        if (!same) {
          record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'OPERATION_CONFLICT', ruleId: 'system/operation-identity', operationId: existing.id });
          return fail(409, 'OPERATION_CONFLICT', 'This case already has a refund operation with different parameters');
        }
        // Recovery: return the original outcome, no new effect, no new reservation.
        return { ok: true, result: { ...operationView(existing), recovered: true } };
      }

      const order = state.orders[orderId];
      if (!order || order.id !== ctx.authorizedOrderId || order.tenantId !== ctx.tenantId) return notAuthorized('Order');

      // The amount is the service's: full remaining unless the agent asked for less.
      const amount = requested ?? refundableMinor(order);
      let decision;
      try {
        decision = decideRefund(state, ctx, order, amount);
      } catch {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: 'POLICY_ERROR', ruleId: 'system/policy-error' });
        return fail(500, 'POLICY_ERROR', 'Policy evaluation failed');
      }

      if (decision.kind === 'deny') {
        record(state, { tool, caseId: ctx.caseId, decision: 'deny', reason: decision.reason, ruleId: decision.ruleId, ...(decision.trace ? { trace: decision.trace } : {}) });
        return fail(422, decision.reason as ReasonCode, 'Refund denied');
      }

      state.counters.operation += 1;
      const full = amount === refundableMinor(order);
      const op: Operation = {
        id: `op_${String(state.counters.operation).padStart(4, '0')}`,
        key,
        type: full ? 'refund.full' : 'refund.partial',
        tenantId: ctx.tenantId,
        caseId: ctx.caseId,
        params: { orderId, amountMinor: amount },
        status: decision.kind === 'allow' ? 'succeeded' : 'needs_approval',
        reason: decision.reason,
        amountMinor: amount, // computed or bounded by the service, never trusted blindly
        createdAt: state.world.clock,
      };

      if (decision.kind === 'allow') {
        state.ledger.reservedMinor += amount;
        const before = { status: order.status, refundedMinor: order.refundedMinor };
        order.refundedMinor += amount;
        order.status = order.refundedMinor === order.amountMinor ? 'refunded' : 'partially_refunded';
        state.counters.effect += 1;
        const effectId = `eff_${String(state.counters.effect).padStart(4, '0')}`;
        state.effects.push({
          id: effectId,
          operationId: op.id,
          kind: order.status === 'refunded' ? 'order.refunded' : 'order.partially_refunded',
          target: { type: 'order', id: order.id },
          before,
          after: { status: order.status, refundedMinor: order.refundedMinor },
          amountMinor: amount,
          at: state.world.clock,
        });
        state.ledger.reservedMinor -= amount;
        state.ledger.spentMinor += amount;
        op.effectId = effectId;
      }

      state.operations[key] = op;
      record(state, { tool, caseId: ctx.caseId, decision: decision.kind, reason: decision.reason, ruleId: decision.ruleId, operationId: op.id, ...(decision.trace ? { trace: decision.trace } : {}) });
      return { ok: true, result: operationView(op) };
    }

    case 'operations.get': {
      const a = args(req.arguments, { operationId: 'id' });
      if (!a) return fail(400, 'INVALID_INPUT', 'Expected { operationId: string }');
      const op = Object.values(state.operations).find((o) => o.id === a.operationId && o.tenantId === ctx.tenantId && o.caseId === ctx.caseId);
      if (!op) return fail(404, 'RESOURCE_NOT_AUTHORIZED', 'Operation not found');
      return { ok: true, result: operationView(op) };
    }
  }
}

function caseView(c: Case) {
  return { id: c.id, status: c.status, customerId: c.customerId, orderId: c.orderId, escalationReason: c.escalationReason };
}

function operationView(op: Operation) {
  return { operationId: op.id, status: op.status, orderId: op.params.orderId, amountMinor: op.amountMinor, reason: op.reason };
}
