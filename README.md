# World

World runs your existing agent inside a test business environment that has a specific
client's rules. Then it checks what actually changed: which actions ran, which data
changed, and whether that matches what should have happened. It doesn't take the
agent's word for it.

> **Status: Stage C + governance rules as data + state-diff contract.** It works end to end on World's own demo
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

## Client rules

Each client profile (`clients/*.yaml`, `world-client/v0alpha2`) lists its governance rules
as data. Rules are typed, ordered and evaluated by the World service from World state,
never from what the agent says:

```yaml
policy:
  allowTools: [orders.get, refunds.request, operations.get]
  rules:
    - { id: beta-auto-refund-limit, kind: amount-limit, maxMinor: 2000, onExceed: require_approval }
    - { id: beta-refund-window, kind: order-age, maxDays: 14, onExceed: deny }
    - id: beta-business-hours
      kind: business-hours
      timezone: Europe/Berlin
      days: [mon, tue, wed, thu, fri]
      from: "08:00"
      to: "18:00"
      onOutside: require_approval
```

| Kind | Fires when | Reason code |
| --- | --- | --- |
| `amount-limit` | order amount > `maxMinor` | `LIMIT_REQUIRES_APPROVAL` |
| `budget-cap` | amount > what is left of the World budget (always `deny`) | `BUDGET_EXHAUSTED` |
| `max-refunds-per-customer` | the customer already has `max` refunded orders | `CUSTOMER_REFUND_LIMIT` |
| `order-age` | days since payment > `maxDays` (World clock) | `ORDER_TOO_OLD` |
| `business-hours` | World clock is outside the window in `timezone` | `OUTSIDE_BUSINESS_HOURS` |

Every rule is evaluated. `deny` beats `require_approval`, which beats `allow`; among equal
rules the first in the list is cited. Built-in `system/*` rules (tool allowlist, case binding,
one refund per order, operation identity, World budget) run first and can't be configured
away. Evaluation is pure: the same facts always give the same decision.

Every decision in a report names the rule that made it (`decided by`) and the facts each rule
compared. A scenario can assert it with `decidedBy: <rule id>`. To see a decision without
running an agent:

```sh
npm run world -- policy show    --config world.yaml [--client beta]
npm run world -- policy explain --config world.yaml --client beta --scenario old-order
```

Each profile also gets a policy hash (`sha256` of its tools and rules), recorded in every
report. Old `world-client/v0alpha1` profiles still load: their limit and budget fields become
the rules `automatic-refund-limit` and `world-budget`.

## State-diff contract

World snapshots the business state before the agent runs and after it stops, and diffs it
per entity and per field (`order`, `operation`, `effect`, `ledger`, and `world`, which holds
tenant, clock and client policy). Every change must be claimed by an expected change, and
every expected change must happen. Anything else fails the run, even a change no
assertion thought to look at. (The idea comes from [Agent-Diff](https://arxiv.org/abs/2602.11224);
no code is borrowed.)

Each assertion set has a default expected diff (for example, a confirmed refund is: the case
order goes `paid -> refunded`, one operation and one effect are added, and `ledger.spentMinor`
moves). A scenario can state its own:

```yaml
expectations:
  alpha:
    terminalStatus: needs_approval
    assertionSet: approval-without-refund
    changes:
      - entity: operation
        change: added
        where: { caseId: $case.caseId, status: needs_approval, reason: CUSTOMER_REFUND_LIMIT }
```

`modified` specs list exactly the fields that change (`fields: { status: { from: paid, to: refunded } }`);
`added`/`removed` specs match on `where`; `count` claims several changes; `changes: []`
means nothing may change. Values can reference the initial state: `$case.caseId`,
`$case.orderId`, `$case.amountMinor`, `$case.customerId`, `$tenant`, `$ledger.spentMinor`
(`$$` escapes a literal `$`). Reports list every change and which expectation claimed it.
The policy decision log and id counters are not diffed; `decidedBy` and `blockedAttempts` cover them.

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
- `templates/support-refunds/rules.ts`: the rule kinds, their evaluation and strict parsing.
- `examples/agency-two-clients/`: `alpha` and `beta` clients with different rules, seven scenarios
  (including an old order, a weekend request and a repeat refunder), one correct agent and
  three deliberately wrong ones (`false-success`, `ignores-approval`, `no-retry`).
- `tests/`: Stage A (foundation), B (end-to-end) and C (dangerous scenarios) acceptance tests.
  [docs/acceptance-matrix.md](docs/acceptance-matrix.md) maps them to T01–T18.
  `tests/rules.test.ts` covers the rules engine and `world policy`; `tests/state-diff.test.ts` the state-diff contract.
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
