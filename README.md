# World

World runs your existing agent inside a test business environment that has a specific
client's rules. Then it checks what actually changed: which actions ran, which data
changed, and whether that matches what should have happened. It doesn't take the
agent's word for it.

> **Status: Stage A spike.** Nothing here is a usable product yet. See
> [docs/adr/0001-emulate-backend.md](docs/adr/0001-emulate-backend.md) for what was validated.

## What exists today

- `templates/support-refunds/`: World's own demo contract (`orders.get`, `refunds.request`,
  `operations.get`) implemented as an [Emulate](https://emulate.dev) custom emulator, plus
  its fixture builder, policy and coverage manifest. It is **not** Stripe-compatible.
- `packages/backend-emulate/`: the only code that imports Emulate.
- `packages/core/`: the agent-plane gateway (sessions, tool routing, fault injection,
  attempts journal) and the `createWorld()` wiring.
- `tests/stage-a.test.ts`: acceptance tests for the foundation (T01–T04, T06–T09, T12, T13/T16).
- `spikes/stage-a/demo.ts`: one scripted agent against the `alpha` and `beta` clients,
  with the first refund response lost after commit.

## Run it

Requires Node 24 (`.nvmrc`).

```sh
npm ci
npm test          # Stage A acceptance tests
npm run typecheck
npm run spike:a   # prints observed effects, attempts, faults and policy decisions
```

No accounts, keys or network access needed. All data is synthetic.

## Trust model (v0: `trusted-local`)

The agent gets a gateway URL and a session token. That's all it gets. Tenant, case,
authorized order and run come from the token on the server side, never from tool
arguments. Emulate runs with `listen: false`, so its routes, snapshots and resets can
only be reached in-process by trusted runner code. This mode does not sandbox hostile
code: an agent with shell or network access could bypass the gateway.

## License

Apache-2.0. Emulate is Apache-2.0 too; see its `THIRD_PARTY_NOTICES.md`.
