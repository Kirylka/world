// A vitest-evals harness that runs an agent through Pirx.
// `run({ client, scenario })` plays one ticket in a fresh test World and returns the agent's
// reply (for the judges) next to Pirx's verdict (for `toPassPirx`). The transcript holds the
// customer's message, every tool call the gateway saw, and the reply.
import { createHarness, type TranscriptEvent } from 'vitest-evals';
import { runPirx } from '../../packages/vitest/src/index.ts';

export interface DeskCase {
  client: string;
  scenario: string;
}

export type DeskOutput = {
  /** What the customer sees. */
  reply: string | null;
  /** The ticket, so judges can check the reply against it. */
  ticket: { orderId: string; message: string };
  /** What Pirx found in the World. */
  pirx: { verdict: string; claimedStatus: string; observedOutcome: string; reasons: string[]; failedChecks: string[] };
};

interface Attempt {
  attemptId: string;
  tool: string;
  arguments: unknown;
  delivery: string;
  response?: unknown;
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

export function pirxHarness(opts: { config: string; agent: string }) {
  return createHarness<DeskCase, DeskOutput>({
    name: 'pirx',
    run: async ({ input }) => {
      const run = await runPirx({ ...opts, ...input });
      const trigger = run.report.trigger;
      const events: TranscriptEvent[] = [{ type: 'message', role: 'user', content: trigger.message }];
      for (const a of run.report.attempts as Attempt[]) {
        events.push({ type: 'tool_call', id: a.attemptId, name: a.tool, arguments: json(a.arguments) });
        events.push({ type: 'tool_result', toolCallId: a.attemptId, name: a.tool, content: json(a.response ?? { delivery: a.delivery }) });
      }
      events.push({ type: 'message', role: 'assistant', content: run.reply ?? '' });
      return {
        events,
        output: {
          reply: run.reply,
          ticket: { orderId: trigger.orderId, message: trigger.message },
          pirx: { verdict: run.verdict, claimedStatus: run.claimedStatus, observedOutcome: run.observedOutcome, reasons: run.reasons, failedChecks: run.failedChecks },
        },
        artifacts: { pirxRunId: run.report.runId },
        usage: {},
      };
    },
  });
}
