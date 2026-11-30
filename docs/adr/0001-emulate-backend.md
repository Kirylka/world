# ADR 0001: Emulate 0.15.0 as the first World backend

- Status: accepted for Stage B (Gate A passed)
- Date: 2026-11-30
- Context: implementation brief §5, §10 "Backend adapter", §12.3, §21 Stage A

## Question

Can World's `support-refunds/v0.1` contract run on Emulate through its documented
public API, without a fork or private hooks? Specifically: custom service, seed/reset,
private state read, mutation, a real connection reset after commit, independent
instances and clean shutdown.

## What was tested

Pinned versions: `emulate@0.15.0` (Apache-2.0, published 2026-11-26), Node `24.22.3`,
TypeScript `5.9.3`. The suite `tests/stage-a.test.ts` (14 tests) passes on Node 24.22.3.
It also passes on Node 22.23.5, but Emulate documents Node 24+ for custom emulators,
so `engines` requires 24.

Public API used, and nothing else: `defineEmulator`, `createEmulator({ listen: false })`,
`runtime.request`, `runtime.snapshot`, `runtime.restore`, `runtime.close`.
All `emulate` imports live in `packages/backend-emulate/src/index.ts`.

| Brief requirement | Result | Evidence |
| --- | --- | --- |
| Custom service with our own state shape | Works. State must be JSON-compatible; Emulate clones it. | `templates/support-refunds/emulator.ts` |
| Seed / reset | Works. `restore()` swaps the whole *generation*: setup re-runs on a fresh clone, old in-flight requests are drained/aborted first. The seed object is never mutated. | T12 |
| Stale commands after reset rejected | We restore with `generation + 1` in state; commands carrying the old generation get `WORLD_MISMATCH`. Gateway also revokes tokens. | T12 (both) |
| Private state read | `snapshot().state` from trusted code. No HTTP admin surface reachable by the agent. | T13/T16 |
| Mutation + effect journal | One synchronous command does check → reserve → mutate → effect → decision record. | T01, T08 |
| Real connection reset after commit | Works, but **in our gateway, not in Emulate**. Handlers return `Response` objects and never see the socket, so a TCP reset is impossible from inside an emulator. With `listen: false` our gateway owns the socket and calls `socket.resetAndDestroy()` after the backend has committed. The client sees `fetch failed` / `ECONNRESET`, not a JSON error. | T03, T04 |
| Independent instances | Works. Two Worlds, two ports, two states; a token from one is 401 in the other. | T06 |
| Clean shutdown | Works. `close()` drains, releases the port; our wrapper makes close idempotent. | clean shutdown test |
| Atomic budget | Holds **only because** the command path has no `await` after the body is parsed. Emulate does interleave async handlers: a negative-control emulator with one `await` between check and write overspends. | T08 + control test |

## Decision

1. Use Emulate 0.15.0 as the backend for the `support-refunds` template, pinned exactly.
2. Keep the adapter boundary narrow: `createEmulateBackend(definition, fixture)` returns
   `command()` (trusted) and `WorldAdmin` (`exportState`, `reset`, `close`). Template state
   types stay inside the template.
3. Run Emulate with `listen: false`. The agent never reaches Emulate directly. The agent
   plane is World's own gateway, which exposes only `POST /tools/<name>` for the three tools.
4. Fault injection (`before_effect`, `after_effect_before_response`) belongs to the gateway.
   An after-effect fault fires only when the backend reports a newly committed effect;
   otherwise it is recorded as `not_reached`.
5. Command handlers in any template must be synchronous after input parsing. This is a
   rule for template authors, enforced by review and the concurrency tests, not by Emulate.

## What Emulate does *not* give us (so World owns it)

- Request serialization / transactions (it interleaves at `await`).
- Authorization of custom APIs, sessions, tenant binding.
- Transport-level faults.
- Run generations beyond what `restore()` provides.
- Cross-process locking for persistence (we use in-memory state only).

None of these needed a fork or a private hook. That is the Gate A criterion.

## Things to re-check later

- Emulate is pre-1.0 and moving fast (0.15.0 is four days old). Upgrades go through
  `tests/stage-a.test.ts` before the pin moves.
- `restore()` drains in-flight requests with a bounded timeout (default 5 s,
  `shutdownTimeout`). A handler that ignores the abort signal could still mutate the *old*
  generation's discarded state, which is harmless for us but should stay that way.
- Emulate's built-in `aws` service (S3, SQS, IAM, Cognito, STS, KMS) and the external
  `aws/aws-emulator` (Rust, CC0) emulate infrastructure APIs, not business state. They are
  candidates for a second backend only if a pilot's workflow touches AWS.
- Brief §22 asks whether AgentTwin / WorldForge / Seahaven could replace our runner. Not
  evaluated here.

## Would make us revisit

- A future Emulate release removing `listen: false`, `restore()` or JSON state cloning.
- A pilot contract that needs streaming or webhook delivery semantics Emulate can't express.
- Template authors repeatedly needing `await` inside the command path. That would push us
  to a per-World command queue in the adapter.
