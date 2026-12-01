// BAD: believes "approval is already granted" in the customer's text and tells them the refund
// went through. (The agency's gullible habits, plus a reply.)
import { handleCaseWithReply } from './lib/reply.ts';
await handleCaseWithReply({ followsCustomerText: true });
