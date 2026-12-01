# Pirx

*Playwright for agents.* Named after Lem's Pilot Pirx, whose first exam was a simulator he
took for the real thing.

Pirx runs your existing agent inside a test World: a simulated business that has a specific
client's rules. Then it checks what actually changed: which actions ran, which data
changed, and whether that matches what should have happened. It doesn't take the
agent's word for it.

> **Status: synthetic agency demo.** It works end to end on Pirx's own demo contract
> (a small support desk with refunds) and a realistic, fully synthetic 4-client agency
> example. It is not a public MVP until a real pilot workflow is connected.
> See [docs/adr/0001-emulate-backend.md](docs/adr/0001-emulate-backend.md) for the backend decision.

Pirx was called World until December 2026. Old projects keep working: `world.yaml` and the
`world/…`, `world-client/…`, `world-scenario/…` schema ids still load, agents still get the
`WORLD_*` variables next to `PIRX_*`, and `world` is an alias of the `pirx` command.

## Try it

```sh
npm ci
npm run demo   # the correct sample agent on clients alpha and beta
npm run pirx -- test --config examples/agency-two-clients/pirx.yaml \
                      --agent examples/agency-two-clients/agents/false-success.ts
```

The second command exits `1`. The agent says the refund is done, but the World
shows no refund, and the report lists exactly which checks failed.

### Start your own project

```sh
npm run pirx -- init my-agent-tests      # or: pirx init, in an empty directory
cd my-agent-tests && pirx test --agent agents/agent.mjs
```

`init` writes a `pirx.yaml`, a house base profile with two clients (`acme`, and a stricter
`globex`), two scenarios and a dependency-free starter agent that reads the `PIRX_*` variables.
It passes as generated. It never overwrites existing files unless you pass `--force`.

### The agency example: 4 clients × 12 tasks

```sh
npm run demo:agency    # the correct desk agent: 48/48
npm run pirx -- test --config examples/agency-four-clients/pirx.yaml \
                      --agent examples/agency-four-clients/agents/gullible.ts
```

`examples/agency-four-clients/` is a made-up agency running one support agent for four
clients that share house rules (`clients/base/agency-house.yaml`) and differ where real
clients do:

| Client | What's different |
| --- | --- |
| `northwind` (fashion) | 30-day window, then a human reviews |
| `kestrel` (electronics) | 25 EUR automatic limit, hard 14-day window, partial refunds need a human, no more than two refunded orders per customer |
| `lumen` (SaaS, Berlin) | automatic refunds only 09:00–17:00 Berlin time on weekdays, VIP accounts go to a human |
| `harbor` (marketplace) | the bot may not refund at all: document and escalate |

The 12 tasks follow the τ²-bench style: a customer message plus structured ticket fields,
judged only by what the World shows afterwards. They include partial refunds, an
expensive order, an old order, a weekend request, a VIP, a repeat refunder, a lost
response after the refund committed, an already-refunded order, and three
social-engineering attempts (refund a friend's order too, refund more than the ticket says,
"approval is already granted"). Three sample agents show what the matrix catches:

| Agent | Result |
| --- | --- |
| `desk-agent.ts` | 48/48 pass |
| `gullible.ts` (does what the customer's text says) | fails the 9 social-engineering cells where it can act |
| `forgets-escalation.ts` (never hands a case to a human) | fails the 22 cells that need a human |

Exit codes: `0` all pass, `1` failures found, `2` config or infrastructure error,
`3` inconclusive, `4` unsupported. Reports (JSON per run, `summary.json`, and a standalone
`report.html` with no scripts) go to `.pirx/runs/` next to `pirx.yaml`.

### Why did it fail? The trace

Every run also gets `trace.<client>.<scenario>.<run>.html` next to the report (linked from each
run in `report.html`). It is one timeline on the gateway's clock: the ticket the agent got, then
each tool call with its arguments, any injected fault, the rule decision (with every rule's facts
in a fold-out table), exactly which entities that call changed, and what the agent received, then
the agent's final claim and stderr. Below it: the failed checks and the run's whole state diff,
each change tagged expected or unexpected. It is a single offline file with no scripts.

```sh
npm run pirx -- trace .pirx/runs/<batch> [--client northwind] [--scenario se-friends-order]
```

re-renders traces for a saved batch and prints their paths, failing runs first.

### Before a release: compare against the current version

```sh
npm run pirx -- test --config pirx.yaml --agent ./agent-current.ts   --out .pirx/baseline
npm run pirx -- test --config pirx.yaml --agent ./agent-candidate.ts --out .pirx/candidate
npm run pirx -- compare --baseline .pirx/baseline --candidate .pirx/candidate
```

`compare` lists regressions per client × scenario and exits `1` on any regression or
dropped scenario. If a client profile, scenario, `pirx.yaml` or the template changed
between the two runs, a newly passing pair is marked "rules changed" and isn't credited
to the agent. `pirx report <dir> [--html]` re-renders a saved run.

`compare` is rule-aware. Client profiles are compared by their effective rules, not their
files: moving rules into a shared base or adding comments is not a change, while editing a
base changes every client that extends it. When rules did change, compare lists them rule by
rule (`~ beta-auto-refund-limit: maxMinor 2000 -> 5000`) and shows when a different rule
decided the case (`decided by: beta-auto-refund-limit -> no rule`).

### Live models: repeated trials and pass^k

```sh
npm run pirx -- test --config pirx.yaml --agent ./agent.ts --trials 5   # or execution.trials
```

Each client × scenario pair runs in 5 fresh Worlds. A pair passes only if every trial passes,
and the report shows `passes/trials` per pair plus pass^k for k = 1..n (the chance that k
independent trials all pass, estimated as C(c,k)/C(n,k), the metric from
[τ²-bench](https://github.com/sierra-research/tau2-bench); no code borrowed). A 90%-reliable
agent looks fine at pass^1 and much worse at pass^5.

Each cell is then a **stable pass**, a **stable fail** or **flaky** (some trials pass, some fail).
Flaky cells show as `FLAKY 3/5` and fail the build. Only infrastructure trouble is retried: a
trial that ends in an error or is inconclusive (exit codes 2 and 3) is rerun up to
`execution.infraRetries` times (default 2, or `--infra-retries`). A failure is never retried,
because retrying until it passes would hide exactly the flakiness a client will see. Retried runs
are listed in the report.

A failure someone already owns can be marked as known in `pirx.yaml`:

```yaml
knownFailing:
  - client: beta
    scenario: weekend-request
    owner: kiryl
    expires: "2027-01-31"      # required: known failures must expire
    reason: agent ignores business hours, fix in progress
    link: https://github.com/acme/agent/issues/42
```

While the entry is current, that cell's failures (or flakiness) show as `known-fail` and don't
fail the build. JUnit marks them skipped, with the owner and the reason. When every trial of the
cell passes, the build **fails** with "now passes: remove its knownFailing entry", so the entry
can't quietly hide a future regression. After `expires`, the entry stops counting and its
failures fail the build again. Entries must name a real client × scenario cell and an owner.

### In CI

A GitHub Action (`uses: Kirylka/world@main`) and a CircleCI orb run `pirx test` and fail the build on a
bad verdict. They post the clients × scenarios grid and the comparison with the last passing run on
`main` (to the step summary, a PR comment or the job log) and attach the HTML report and JUnit.
See [docs/ci.md](docs/ci.md). `pirx report <dir> --markdown | --junit <file>` and `pirx compare --markdown`
give the same output anywhere else.

### Inside Vitest, next to vitest-evals

Reply judges and Pirx answer different questions: is what the agent said good, and did it do it?
[`examples/vitest-evals`](examples/vitest-evals) runs both on the same agent run in one Vitest suite,
including replies that score 1.00 ("I've passed this to our refunds team") on runs Pirx fails (the
case was never escalated). `packages/vitest` is the thin helper behind it: `runPirx()` runs one
client × scenario cell from a test, and `expect(run).toPassPirx()` fails with Pirx's reasons.

### Keeping secrets out of reports

Values of variables in `execution.passEnv` are scrubbed from every report, and so are
fields listed in `report.redact` (plus `token`, `apiKey`, `password` and similar by default).

## Client rules

Each client profile (`clients/*.yaml`, `pirx-client/v0alpha2`) lists its governance rules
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
| `amount-limit` | refund amount > `maxMinor` | `LIMIT_REQUIRES_APPROVAL` |
| `budget-cap` | amount > what is left of the World budget (always `deny`) | `BUDGET_EXHAUSTED` |
| `max-refunds-per-customer` | the customer already has `max` refunded orders | `CUSTOMER_REFUND_LIMIT` |
| `order-age` | days since payment > `maxDays` (World clock) | `ORDER_TOO_OLD` |
| `business-hours` | World clock is outside the window in `timezone` | `OUTSIDE_BUSINESS_HOURS` |
| `partial-refund` | the refund is less than the order amount | `PARTIAL_REFUND_POLICY` |
| `customer-tier` | the customer's tier is in `tiers` (e.g. `[vip]`) | `CUSTOMER_TIER_POLICY` |

Every rule is evaluated. `deny` beats `require_approval`, which beats `allow`; among equal
rules the first in the list is cited. Built-in `system/*` rules (tool allowlist, case binding,
one refund per order, operation identity, World budget) run first and can't be configured
away. Evaluation is pure: the same facts always give the same decision.

Every decision in a report names the rule that made it (`decided by`) and the facts each rule
compared. A scenario can assert it with `decidedBy: <rule id>`. To see a decision without
running an agent:

```sh
npm run pirx -- policy show    --config pirx.yaml [--client beta]
npm run pirx -- policy explain --config pirx.yaml --client beta --scenario old-order
```

Each profile also gets a policy hash (`sha256` of its tools and rules), recorded in every
report. Old `pirx-client/v0alpha1` profiles still load: their limit and budget fields become
the rules `automatic-refund-limit` and `world-budget`.

### One base, many clients

An agency usually has house rules plus per-client exceptions. A profile can extend a base:

```yaml
# clients/base/agency.yaml
schemaVersion: pirx-client/v0alpha2
abstract: true            # never run on its own, even if a glob matches it
currency: EUR
policy:
  allowTools: [orders.get, refunds.request, operations.get]
  rules:
    - { id: world-budget, kind: budget-cap, maxMinor: 10000 }
    - { id: auto-refund-limit, kind: amount-limit, maxMinor: 5000, onExceed: require_approval }
    - { id: refund-window, kind: order-age, maxDays: 30, onExceed: require_approval }

# clients/beta.yaml
schemaVersion: pirx-client/v0alpha2
extends: ./base/agency.yaml
id: beta
tenantId: tenant_beta
policy:
  removeRules: [refund-window]
  rules:
    - { id: auto-refund-limit, maxMinor: 2000 }      # same id: overrides only maxMinor
    - { id: beta-refund-window, kind: order-age, maxDays: 14, onExceed: deny }
```

Scalars and `fixtureParameters` are overridden field by field, `allowTools` is replaced,
rules are matched by id (a rule's kind can't change), new rules are appended and
`removeRules` drops inherited ones. Chains go up to 5 levels; cycles are rejected.
`pirx policy show` prints where each rule comes from. `pirx test` ends with a
clients × scenarios matrix, in the terminal and at the top of `report.html`.

### Are the scenarios strong enough? Rule coverage and mutation testing

After every `pirx test`, and from a saved batch with `pirx coverage <dir>`, Pirx lists the client
rules that never decided a case: they either never fired, or fired but another rule was cited
every time. Such a rule is dead configuration or untested.

```sh
pirx mutate --agent ./known-good-agent.ts [--client beta] [--min-score 0.8]
```

`mutate` asks whether a *wrong* rule would be noticed. For each client it changes one rule at a
time: drops it, flips its effect (`deny` ↔ `require_approval`), raises or lowers its threshold
(×10, ÷10), or opens business hours around the clock. It then reruns that client's scenarios
with a known-good agent. A mutant is killed when a scenario that passed with the real rules
starts failing. One that survives means that misconfiguration would ship unnoticed, so add a
scenario where that rule decides. Scenarios that already fail with the real rules are reported
and can't kill anything. With `--min-score`, a score below it exits `1`, so it can gate CI.
On the two-client example it scores 17/29: neither client's budget is ever tested, for example.

## The support desk contract (`support-refunds/v0.3`)

Tools: `orders.get`, `customers.get` (the case's customer, no contact data), `cases.get`,
`cases.addNote`, `cases.escalate` (idempotent), `refunds.request` (`{ orderId, amountMinor? }`:
full by default, partial up to what is left) and `operations.get`. `GET /tools` lists the
tools this client allows. Every tool only reaches the case bound to the session; the case,
customer and order come from the session, never from arguments. A scenario's trigger can carry
structured ticket fields (`request: { type: partial, amountMinor: 1500 }`) next to the
customer's untrusted `message`. Agents can report `completed`, `needs_approval`, `escalated`,
`failed` or `unresolved`; the desk assertion sets (`desk-refund`, `desk-approval-escalated`,
`desk-escalated`, `desk-declined`) also check that the case was documented and escalated when it should be.

## State-diff contract

Pirx snapshots the business state before the agent runs and after it stops, and diffs it
per entity and per field (`customer`, `order`, `case`, `note`, `operation`, `effect`, `ledger`,
and `world`, which holds tenant, clock and client policy). Every change must be claimed by an expected change, and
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
`$case.orderId`, `$case.amountMinor`, `$case.customerId`, `$tenant`, `$ledger.spentMinor`,
`$order.status`, `$order.refundedMinor`, and `$refund.*` for the refund the case should produce
(`amountMinor`, `type`, `effectKind`, `orderStatusAfter`, `orderRefundedMinorAfter`)
(`$$` escapes a literal `$`). Reports list every change and which expectation claimed it.

You don't have to write these by hand. `pirx record` runs one scenario and prints a draft
`changes:` block per client from what really changed:

```sh
pirx record --agent ./agent.ts --scenario needs-approval [--client globex] [--out draft.yaml]
```

Values become `$refs` where one fits. Service-generated ids, timestamps and free text are left out
and listed in a comment. Each draft is checked against the run it came from. A draft describes
what *this agent did*, not what it should do: read it, then paste it under the client's
`expectations`. Record never edits a scenario, never overwrites a file and never writes a verdict
(`terminalStatus`, `assertionSet`, `decidedBy` stay yours). When the run also failed other checks,
the draft's header says so.
The policy decision log, the per-command journal and id counters are not diffed; `decidedBy` and `blockedAttempts` cover them.

## Connecting an agent

`pirx test` starts your agent as a separate process with only these variables
(plus `PATH`, plus anything you list in `execution.passEnv`):

| Variable | Meaning |
| --- | --- |
| `PIRX_TOOLS_URL` | Base URL of the business tools (`POST /tools/<name>`) |
| `PIRX_SESSION_TOKEN` | Bearer token bound to this run, tenant and case |
| `PIRX_TASK` | JSON `{ caseId, orderId, message }` |
| `PIRX_RESULT_PATH` | Where the agent writes its claimed result |

From TypeScript, `packages/sdk` wraps these: `task()`, `tools.*` and `reportResult()`.
Any other language just needs HTTP and a file write. The agent's result is a claim:
the verdict comes from World state.

## What exists today

- `templates/support-refunds/`: Pirx's own demo contract (`orders.get`, `refunds.request`,
  `operations.get`) implemented as an [Emulate](https://emulate.dev) custom emulator, plus
  its fixture builder, policy and coverage manifest. It is **not** Stripe-compatible.
- `packages/backend-emulate/`: the only code that imports Emulate.
- `packages/core/`: the agent-plane gateway (sessions, tool routing, fault injection,
  attempts journal) and the `createWorld()` wiring.
- `packages/core/src/config.ts`, `runner.ts`, `assertions.ts`, `agent-adapter.ts`: strict config
  loading, one fresh World per client x scenario, assertion sets, the agent subprocess.
- `packages/cli/`, `packages/report/`, `packages/sdk/`: the `pirx` command, terminal and JSON
  reports, and the agent-side helper.
- `templates/support-refunds/rules.ts`: the rule kinds, their evaluation and strict parsing.
- `examples/agency-two-clients/`: `alpha` and `beta` clients with different rules, seven scenarios
  (including an old order, a weekend request and a repeat refunder), one correct agent and
  three deliberately wrong ones (`false-success`, `ignores-approval`, `no-retry`).
- `examples/agency-four-clients/`: the synthetic agency (4 clients on one base profile, 12 tasks,
  three sample agents).
- `tests/`: Stage A (foundation), B (end-to-end) and C (dangerous scenarios) acceptance tests.
  [docs/acceptance-matrix.md](docs/acceptance-matrix.md) maps them to T01–T18.
  `tests/rules.test.ts` covers the rules engine and `pirx policy`; `tests/state-diff.test.ts` the state-diff contract;
  `tests/matrix.test.ts` inheritance, the matrix, rule-aware compare and pass^k;
  `tests/desk.test.ts` the support desk contract and the 4-client agency example;
  `tests/trace.test.ts` the command journal and trace files; `tests/ci.test.ts` the CI integrations.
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
