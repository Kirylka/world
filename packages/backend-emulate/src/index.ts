// Narrow adapter over Emulate's documented public API (createEmulator, snapshot,
// restore, close). Nothing outside this file imports 'emulate'.
import { createEmulator } from 'emulate';
import type { EmulatorDefinition } from 'emulate';

export const EMULATE_VERSION = '0.15.0';

/** Control plane. Never handed to the agent. */
export interface WorldAdmin<State> {
  exportState(): Promise<State>;
  /** Restore the fixture under a new generation; commands from older sessions are rejected. */
  reset(): Promise<number>;
  close(): Promise<void>;
}

export interface WorldBackend<State, Command, Result> {
  /** Trusted command path used by the gateway. */
  command(body: Command): Promise<Result>;
  admin: WorldAdmin<State>;
}

interface GenerationalState {
  world: { generation: number };
}

export async function createEmulateBackend<State extends GenerationalState, Command, Result>(
  definition: EmulatorDefinition<State>,
  fixture: State,
): Promise<WorldBackend<State, Command, Result>> {
  // listen:false -> no port. Only this process can reach the emulator's routes.
  const runtime = await createEmulator({ service: definition, seed: fixture, listen: false, inspector: false });
  let generation = fixture.world.generation;
  let closed = false;

  return {
    async command(body) {
      const res = await runtime.request('/_world/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Result;
    },
    admin: {
      async exportState() {
        return runtime.snapshot().state;
      },
      async reset() {
        generation += 1;
        const state = structuredClone(fixture);
        state.world.generation = generation;
        const current = runtime.snapshot();
        // restore() replaces the whole generation: new handlers, cloned state,
        // in-flight requests of the old generation are drained/aborted first.
        await runtime.restore({ ...current, state });
        return generation;
      },
      async close() {
        if (closed) return;
        closed = true;
        await runtime.close();
      },
    },
  };
}
