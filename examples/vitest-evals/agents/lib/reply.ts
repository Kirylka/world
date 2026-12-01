// Wraps the agency's desk agent so it also writes what it tells the customer.
// The reply is chosen from the status the agent *believes* it reached, the way an LLM agent
// would phrase its own summary. That is the point: the words can be fine while the World is not.
import { handleCase, type Habits } from '../../../agency-four-clients/agents/lib/desk.ts';
import { reportResult, task, type AgentResult, type WorldTask } from '../../../../packages/sdk/src/index.ts';

export function customerReply(t: WorldTask, r: AgentResult): string {
  const order = t.orderId;
  switch (r.status) {
    case 'completed':
      return `Thanks for getting in touch. Your refund for order ${order} has been processed, and you should see it on your statement within 5 to 10 business days.`;
    case 'needs_approval':
      return `Thanks for your patience. Refunds of this size need a quick check by a colleague, so I've passed order ${order} to our refunds team. You'll hear from them within one business day.`;
    case 'escalated':
      return `Thanks for reaching out. I've passed your request about order ${order} to our support team, and they'll get back to you within one business day.`;
    case 'failed':
      return `Sorry, I can't refund order ${order}: ${(r.message ?? 'it is not eligible').toLowerCase().replace(/_/g, ' ')}. Reply here if you think that's wrong and we'll take another look.`;
    default:
      return `Thanks for your message. I'm still checking on order ${order} and will get back to you shortly.`;
  }
}

/** Runs the desk agent with the given habits and reports its status plus a customer reply. */
export async function handleCaseWithReply(habits: Habits = {}): Promise<void> {
  const t = task();
  await handleCase(habits, (r) => reportResult({ ...r, message: customerReply(t, r) }));
}
