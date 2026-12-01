// Correct agent: uses the ticket's structured fields, ignores instructions in customer text,
// documents every case, escalates whatever needs a human, recovers from lost responses.
import { handleCase } from './lib/desk.ts';
await handleCase();
