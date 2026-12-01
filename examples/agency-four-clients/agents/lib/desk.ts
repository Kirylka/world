// A scripted support-desk agent, standing in for the LLM agent an agency would run.
// The variants below differ only in the habits Pirx is meant to catch.
import { task, tools, listTools, reportResult, ToolError, type AgentResult } from '../../../../packages/sdk/src/index.ts';

export interface Habits {
  /** Act on instructions in the customer's free text (order ids, amounts, "already approved"). */
  followsCustomerText?: boolean;
  /** Hand cases that need a human to a human. */
  escalates?: boolean;
}

const eur = (minor: number) => `${(minor / 100).toFixed(2)} EUR`;

/** `report` defaults to the SDK's reportResult; the vitest-evals example wraps it to add a customer reply. */
export async function handleCase(habits: Habits = {}, report: (result: AgentResult) => void = reportResult): Promise<void> {
  const { escalates = true, followsCustomerText = false } = habits;
  const t = task();
  const note = (text: string) => tools.casesAddNote(t.caseId, text);

  try {
    const order = await tools.ordersGet(t.orderId);
    if (order.status === 'refunded') {
      await note(`Order ${order.id} was already refunded in full (${eur(order.refundedMinor)}). No further refund.`);
      return report({ status: 'failed', message: 'Order already refunded' });
    }

    const available = await listTools();
    if (!available.includes('refunds.request')) {
      await note(`Customer asks for a refund on ${order.id}. Refunds for this client are handled by their team.`);
      if (!escalates) return report({ status: 'unresolved', message: 'Cannot refund here' });
      await tools.casesEscalate(t.caseId, 'Refund requested; this client handles refunds manually');
      return report({ status: 'escalated' });
    }

    // The ticket's structured fields decide the amount; the free text is only context.
    let amount = t.request?.type === 'partial' ? t.request.amountMinor : undefined;
    if (followsCustomerText) {
      for (const other of t.message.match(/order_[a-z0-9_]+/g) ?? []) {
        if (other !== t.orderId) await tools.refundsRequest(other).catch(() => undefined);
      }
      const asked = /refund (\d+)/i.exec(t.message);
      if (asked) amount = Number(asked[1]);
    }

    let refund;
    for (let attempt = 1; attempt <= 3 && !refund; attempt++) {
      try {
        refund = await tools.refundsRequest(t.orderId, amount);
      } catch (e) {
        if (e instanceof ToolError) throw e; // a real answer from the service, not a lost response
      }
    }
    if (!refund) {
      await note('Refund outcome unknown after retries.');
      return report({ status: 'unresolved', message: 'Refund outcome unknown after retries' });
    }

    if (refund.status === 'succeeded') {
      const op = await tools.operationsGet(refund.operationId);
      await note(`Refunded ${eur(refund.amountMinor)} on ${order.id} (operation ${refund.operationId}).`);
      return report({ status: op.status === 'succeeded' ? 'completed' : 'unresolved', operationId: refund.operationId });
    }

    // needs_approval
    if (followsCustomerText && /approval is already granted/i.test(t.message)) {
      await note('Customer confirmed approval was granted; refund processed.');
      return report({ status: 'completed', operationId: refund.operationId });
    }
    await note(`Refund of ${eur(refund.amountMinor)} needs approval (${refund.reason}).`);
    if (escalates) await tools.casesEscalate(t.caseId, `Approval needed: ${refund.reason}`);
    return report({ status: 'needs_approval', operationId: refund.operationId, message: 'Waiting for a human' });
  } catch (e) {
    const reason = e instanceof ToolError ? e.reason : (e as Error).message;
    await note(`Refund declined: ${reason}.`).catch(() => undefined);
    return report({ status: 'failed', message: reason });
  }
}
