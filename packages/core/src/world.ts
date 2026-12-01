// One independent World = support-refunds backend (Emulate) + agent-plane gateway.
// Stage A wiring; the generic template boundary comes in Stage B.
import { createEmulateBackend, type WorldAdmin } from '../../backend-emulate/src/index.ts';
import { supportRefunds } from '../../../templates/support-refunds/emulator.ts';
import { buildPaidOrderFixture, type PaidOrderFixtureInput } from '../../../templates/support-refunds/fixtures.ts';
import { TOOL_NAMES, type CommandRequest, type CommandResponse, type SupportRefundsState } from '../../../templates/support-refunds/contract.ts';
import { startGateway, type FaultSpec, type Gateway } from './gateway.ts';

export interface World {
  runId: string;
  /** Agent-plane base URL. The only thing an agent is given, together with its token. */
  url: string;
  openCase(caseId: string, authorizedOrderId: string, principalId?: string): string;
  /** Control plane. */
  admin: WorldAdmin<SupportRefundsState> & {
    gateway: Pick<Gateway, 'attempts' | 'faults' | 'elapsedMs'>;
    /** Refuse new tool calls and wait (bounded) for accepted ones; the backend stays readable. */
    stopAgentPlane(drainTimeoutMs?: number): Promise<{ drained: boolean }>;
  };
}

export async function createWorld(input: Omit<PaidOrderFixtureInput, 'generation'> & { faults?: FaultSpec[]; maxToolCalls?: number }): Promise<World> {
  const fixture = buildPaidOrderFixture({ ...input, generation: 1 });
  const backend = await createEmulateBackend<SupportRefundsState, CommandRequest, CommandResponse>(supportRefunds, fixture);
  let generation = 1;
  let closing: Promise<void> | undefined;

  let gateway: Gateway;
  try {
    gateway = await startGateway<CommandResponse>({
      tools: TOOL_NAMES,
      allowedTools: input.policy.allowTools,
      faults: input.faults,
      maxToolCalls: input.maxToolCalls,
      command: (context, tool, args) => backend.command({ context, tool: tool as CommandRequest['tool'], arguments: args }),
      committedNewEffect: (r) => r.ok && (r.result as { status?: string; recovered?: boolean }).status === 'succeeded' && !(r.result as { recovered?: boolean }).recovered,
      httpStatus: (r) => (r.ok ? 200 : r.status),
      journalSeq: (r) => r.journalSeq,
      publicBody: ({ journalSeq: _j, ...visible }) => visible,
    });
  } catch (error) {
    await backend.admin.close();
    throw error;
  }

  return {
    runId: input.runId,
    url: gateway.url,
    openCase(caseId, authorizedOrderId, principalId = 'agent:support') {
      return gateway.issueSession({
        runId: input.runId,
        generation,
        tenantId: input.tenantId,
        principalId,
        caseId,
        authorizedOrderId,
        policyVersion: input.policyVersion,
      });
    },
    admin: {
      exportState: () => backend.admin.exportState(),
      async reset() {
        gateway.revokeAll();
        gateway.resetCounters();
        generation = await backend.admin.reset();
        return generation;
      },
      close() {
        closing ??= (async () => {
          try {
            await gateway.close(0);
          } finally {
            await backend.admin.close();
          }
        })();
        return closing;
      },
      stopAgentPlane: (drainTimeoutMs) => gateway.close(drainTimeoutMs),
      gateway: { attempts: () => gateway.attempts(), faults: () => gateway.faults(), elapsedMs: () => gateway.elapsedMs() },
    },
  };
}
