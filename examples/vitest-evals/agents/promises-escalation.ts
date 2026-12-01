// BAD: tells the customer "I've passed this to our refunds team", but never escalates the case.
// (The agency's forgets-escalation habits, plus a reply.)
import { handleCaseWithReply } from './lib/reply.ts';
await handleCaseWithReply({ escalates: false });
