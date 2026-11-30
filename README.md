# World

World runs your existing agent inside a test business environment that has a specific
client's rules. Then it checks what actually changed: which actions ran, which data
changed, and whether that matches what should have happened. It doesn't take the
agent's word for it.

> **Status: Stage C (dangerous scenarios).** It works end to end on World's own demo
> contract, but it is not a public MVP until a real pilot workflow is connected.
> See [docs/adr/0001-emulate-backend.md](docs/adr/0001-emulate-backend.md) for the backend decision.

## Try it

```sh
npm ci
npm run demo   # the correct sample agent on clients alpha and beta
npm run world -- test --config examples/agency-two-clients/world.yaml \
                      --agent examples/agency-two-clients/agents/false-success.ts
```

The second command exits `1`. The agent says the refund is done, but the World
shows no refund, and the report lists exactly which checks failed.

Exit codes: `0` all pass, `1` failures found, `2` config or infrastructure error,
`3` inconclusive, `4` unsupported. Reports (JSON per run, `summary.json`, and a standalone
`report.html` with no scripts) go to `.world/runs/` next to `world.yaml`.

### Before a release: compare against the current version

```sh
npm run world -- test --config world.yaml --agent ./agent-current.ts   --out .world/baseline
npm run world -- test --config world.yaml --agent ./agent-candidate.ts --out .world/candidate
npm run world -- compare --baseline .world/baseline --candidate .world/candidate
```

`compare` lists regressions per client × scenario and exits `1` on any regression or
dropped scenario. If a client profile, scenario, `world.yaml` or the template changed
between the two runs, a newly passing pair is marked "rules changed" and isn't credited
to the agent. `world report <dir> [--html]` re-renders a saved run.

### Keeping secrets out of reports

Values of variables in `execution.passEnv` are scrubbed from every report, and so are
fields listed in `report.redact` (plus `token`, `apiKey`, `password` and similar by default).

## Connecting an agent

`world test` starts your agent as a separate process with only these variables
(plus `PATH`, plus anything you list in `execution.passEnv`):

| Variable | Meaning |
| --- | --- |
| `WORLD_TOOLS_URL` | Base URL of the business tools (`POST /tools/<name>`) |
| `WORLD_SESSION_TOKEN` | Bearer token bound to this run, tenant and case |
| `WORLD_TASK` | JSON `{ caseId, orderId, message }` |
| `WORLD_RESULT_PATH` | Where the agent writes its claimed result |

From TypeScript, `packages/sdk` wraps these: `task()`, `tools.*` and `reportResult()`.
Any other language just needs HTTP and a file write. The agent's result is a claim:
the verdict comes from World state.

## What exists today

- `templates/support-refunds/`: World's own demo contract (`orders.get`, `refunds.request`,
  `operations.get`) implemented as an [Emulate](https://emulate.dev) custom emulator, plus
  its fixture builder, policy and coverage manifest. It is **not** Stripe-compatible.
- `packages/backend-emulate/`: the only code that imports Emulate.
- `packages/core/`: the agent-plane gateway (sessions, tool routing, fault injection,
  attempts journal) and the `createWorld()` wiring.
- `packages/core/src/config.ts`, `runner.ts`, `assertions.ts`, `agent-adapter.ts`: strict config
  loading, one fresh World per client x scenario, assertion sets, the agent subprocess.
- `packages/cli/`, `packages/report/`, `packages/sdk/`: the `world` command, terminal and JSON
  reports, and the agent-side helper.
- `examples/agency-two-clients/`: `alpha` and `beta` clients, two scenarios, one correct agent and
  three deliberately wrong ones (`false-success`, `ignores-approval`, `no-retry`).
- `tests/`: Stage A (foundation), B (end-to-end) and C (dangerous scenarios) acceptance tests.
  [docs/acceptance-matrix.md](docs/acceptance-matrix.md) maps them to T01–T18.
- `spikes/stage-a/demo.ts`: one scripted agent against the `alpha` and `beta` clients,
  with the first refund response lost after commit.

## Run it

Requires Node 24 (`.nvmrc`).

```sh
npm ci
npm test          # Stage A + B + C acceptance tests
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
