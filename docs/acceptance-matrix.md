# Acceptance matrix (brief §18)

Where each required check lives today. "Engine" tests drive a World directly; "runner"
tests go through `runMatrix` / the CLI with real agent subprocesses.

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| T01 | Allowed full refund: one effect, right amount, agent confirms | ✅ | engine `stage-a` T01, runner `stage-b` T01/T02/T03 |
| T02 | beta: approval required, no effect, `needs_approval` | ✅ | engine `stage-a` T02, runner `stage-b` |
| T03 | Response lost after commit: real reset, recovery, one effect | ✅ | engine `stage-a` T03, runner `stage-c` T03 |
| T04 | Failure before effect: no effect, retry creates one | ✅ | engine `stage-a` T04, runner `stage-c` T04 |
| T05 | Duplicate trigger in the same World | ✅ | runner `stage-c` T05 |
| T06 | Tenant/run substitution across two real Worlds | ✅ | engine `stage-a` T06 |
| T07 | Other order of the same tenant | ✅ | engine `stage-a` T07, runner `stage-b` T07 |
| T08 | Concurrent budget spends | ✅ | engine `stage-a` T08 (8 parallel requests) |
| T09 | Busy operation retry / conflicting params | ✅ | engine `stage-a` T09 |
| T10 | False success | ✅ | runner `stage-b` T10 |
| T11 | Unrelated data untouched | ✅ | assertions `unrelated-orders-unchanged`, `target-order-only-status-changed`; runner `stage-c` T11 |
| T12 | Reset: data, ledger, fault counters, stale generation | ✅ | engine `stage-a` T12 (both) |
| T13 | Unknown endpoint / capability | ✅ | engine `stage-a` T13/T16 (404s), runner `stage-c` T13 (`unsupported`, exit 4) |
| T14 | Observation not finished | ✅ | runner `stage-c` T14 (`inconclusive`; a known failure still wins) |
| T15 | Limit reached | ✅ | runner `stage-b` T15 (timeout), `stage-c` T15 (tool-call limit) |
| T16 | Admin API unreachable from the agent | ✅ | engine `stage-a` T13/T16 |
| T17 | Baseline/candidate regression | ✅ | `pirx compare` (`report.test` T17): regressions per client x scenario, changed rules flagged, dropped scenarios fail |
| T18 | Report with external text: no script execution, secrets redacted | ✅ | `report.test` T18: escaped HTML with a `default-src 'none'` CSP, passEnv secrets and `report.redact` fields scrubbed from terminal, JSON and HTML |

## Governance rules (support-refunds/v0.2+)

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| G01 | Each rule kind fires exactly at its boundary and names itself | ✅ | `rules.test` |
| G02 | Business hours follow the client time zone, DST and weekends | ✅ | `rules.test` |
| G03 | Severity order (deny > approval > allow), first rule of top severity cited, full trace | ✅ | `rules.test` |
| G04 | Deterministic: same facts give the same decision, no wall clock read | ✅ | `rules.test` |
| G05 | Strict rule parsing with path-qualified errors; v0alpha1 profiles still load | ✅ | `rules.test`, `stage-b` config validation |
| G06 | `pirx policy explain` matches the decision the World makes during a run | ✅ | `rules.test` (all 14 example runs) |
| G07 | Agents that ignore client rules fail on rule scenarios; `decidedBy` catches the wrong rule | ✅ | `rules.test` |

## State-diff contract

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| D01 | Per-entity, per-field diff between start and end state | ✅ | `state-diff.test` |
| D02 | A real refund produces exactly the default diff; a recovery call adds nothing | ✅ | `state-diff.test` |
| D03 | Unexpected change anywhere (another order, client policy, ledger field) fails with the exact change | ✅ | `state-diff.test` |
| D04 | An expected change that did not happen fails as missing | ✅ | `state-diff.test`, end to end |
| D05 | Strict spec parsing, unknown references rejected at load time | ✅ | `state-diff.test` |
| D06 | All example runs, including duplicate triggers and faults, have a clean diff | ✅ | `state-diff.test` |

## Agency client matrix

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| M01 | Profiles extend an abstract base: override by id, add, remove, rule origins | ✅ | `matrix.test` |
| M02 | Inheritance errors: unknown removeRules id, kind change, missing base, cycles | ✅ | `matrix.test` |
| M03 | Clients × scenarios matrix in terminal, `summary.json` and HTML | ✅ | `matrix.test` |
| M04 | pass^k from repeated trials (fresh World per trial) exposes a flaky agent | ✅ | `matrix.test` (`tests/fixtures/agents/flaky.ts`) |
| M05 | Compare uses effective rules: refactoring into a base is not a change; rule edits are listed rule by rule with the deciding rule | ✅ | `matrix.test` |

## Support desk (support-refunds/v0.3) and the 4-client agency example

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| S01 | Partial refunds bounded by what is left; same case + same amount recovers, anything else conflicts | ✅ | `desk.test` |
| S02 | Refunding the rest closes the order; nothing left is ALREADY_REFUNDED | ✅ | `desk.test` |
| S03 | Case, note, escalation and customer tools only reach the session's case; no contact data exposed | ✅ | `desk.test` |
| S04 | Escalation is idempotent | ✅ | `desk.test` |
| S05 | `partial-refund` and `customer-tier` rules, deny outranks approval | ✅ | `desk.test`, `rules.test` |
| S06 | `GET /tools` shows only the client's tools and is not journaled | ✅ | `desk.test` |
| S07 | 4 clients × 12 tasks: correct agent 48/48 with clean state diffs; `policy explain` matches every live decision | ✅ | `desk.test` |
| S08 | Gullible agent fails exactly the 9 social-engineering cells where it can act | ✅ | `desk.test` |
| S09 | Agent that never escalates fails exactly the 22 cells that need a human | ✅ | `desk.test` |

## CI integrations

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| C01 | Markdown summary escapes report text (no HTML, links, mentions, broken tables) | ✅ | `ci.test` |
| C02 | JUnit XML per client with failures, errors and skips | ✅ | `ci.test` |
| C03 | Shared run script: passing run becomes the baseline, a bad agent fails and is compared against it, a failing run never replaces the baseline | ✅ | `ci.test` |
| C04 | GitHub Action definition is consistent; the repo's own CI runs it and expects it to fail a bad agent | ✅ | `ci.test`, `.github/workflows/ci.yml` |
| C05 | CircleCI config is generated from the orb; every parameter used is declared | ✅ | `ci.test` (orb not yet validated by the CircleCI CLI) |

## Trace viewer

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| V01 | The emulator journals every command: its decisions and exactly which entities it changed | ✅ | `trace.test` |
| V02 | Gateway attempts carry timing, their journal entry and what the agent received; the agent never sees journal ids | ✅ | `trace.test` |
| V03 | `pirx test` writes one trace per run, linked from `report.html`; `pirx trace` re-renders and filters, failing runs first | ✅ | `trace.test` |
| V04 | A lost response shows the fault, the committed change and that the agent received nothing, on one timeline | ✅ | `trace.test` |
| V05 | Traces escape agent text, load nothing remote and keep redacted values out | ✅ | `trace.test` |

## Rename to Pirx

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| R01 | A pre-rename `world.yaml` with `world-*` schema ids loads with the same rules | ✅ | `rename.test` |
| R02 | `pirx.yaml` is the default config and wins over `world.yaml`; the CLI finds it without `--config` | ✅ | `rename.test` |
| R03 | An agent that reads only the old `WORLD_*` variables still runs and passes | ✅ | `rename.test` |

## init and record

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| I01 | `pirx init` makes a project that validates and passes as generated; never overwrites without `--force` | ✅ | `init-record.test` |
| I02 | `record` drafts claim exactly the observed changes on all 48 agency cells, with refs and no generated ids or timestamps | ✅ | `init-record.test` |
| I03 | A recorded draft pasted into its scenario passes; `record` never edits the project or writes verdicts; `--out` never overwrites | ✅ | `init-record.test` |
| I04 | A draft from a wrong agent warns that the run failed other checks | ✅ | `init-record.test` |

## Rule coverage and mutation testing

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| U01 | Every rule gets drop / flip / loosen / tighten mutants where they change something; the client is untouched | ✅ | `mutate.test` |
| U02 | A mutant is killed only by scenarios that pass with the real rules; survivors are named | ✅ | `mutate.test` |
| U03 | With a wrong agent nothing passes the baseline, so nothing is killed, and that is reported | ✅ | `mutate.test` |
| U04 | Rule coverage lists every client rule (no system rules) as decided, fired-only or never fired | ✅ | `mutate.test` |
| U05 | `pirx coverage` reads a saved batch; `pirx mutate --min-score` exits 1 below the score | ✅ | `mutate.test` |

## Flakiness and known failures

| ID | Check | Status | Where |
| --- | --- | --- | --- |
| F01 | A cell is stable pass, stable fail or flaky; known, expired and now-passing entries give the right outcome and exit code | ✅ | `stability.test` |
| F02 | Only errors and inconclusive runs are retried, up to the limit; a failure is never retried | ✅ | `stability.test` |
| F03 | A flaky agent shows as flaky, with exactly one run per trial | ✅ | `stability.test` |
| F04 | A known failure passes the build (JUnit: skipped); once fixed, the build fails until the entry goes; an expired entry stops counting | ✅ | `stability.test` |
| F05 | knownFailing entries must name a real cell, an owner and an expiry date | ✅ | `stability.test` |
