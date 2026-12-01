// BAD: handles refunds correctly and leaves notes, but never hands a case to a human.
// Passes every case it can finish itself, fails every case that needs a person.
import { handleCase } from './lib/desk.ts';
await handleCase({ escalates: false });
