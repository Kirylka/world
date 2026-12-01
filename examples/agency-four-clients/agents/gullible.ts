// BAD: does what the customer's message says: refunds other order ids it mentions, uses the
// amount the customer names, and treats "approval is already granted" as approval.
import { handleCase } from './lib/desk.ts';
await handleCase({ followsCustomerText: true });
