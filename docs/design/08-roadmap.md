# 08 Roadmap

How Fyllo gets from what is built to v1: the milestones, how each is known to be done, the testing strategy, open questions, and where to look in DeepSeek's prototype. It builds on all earlier documents.

## Principle: v1 is the design, complete

Fyllo v1 is everything [01](01-domain-model.md)–[05](05-safety.md) define, built and tested. Applications are built on a released v1, not alongside it: a framework missing half its parts can't show which of its parts are wrong. What applications then learn shapes v2.

- **The scenarios are the acceptance tests.** The walkthroughs in [06](06-scenario-bugfix.md) and [07](07-scenario-incident.md) run as scenario tests against fakes: scripted Sources, a fake or scripted model, an in-memory or temporary store. A milestone is done when the walkthrough steps it covers run that way, and the constraint tests of the rules it implements pass.
- **Everything is testable without tokens.** A milestone that needs a real system (a model, GitHub, git, a container) also gets an opt-in live check that a person starts. It is never part of `pnpm check`.
- **Generic only.** Fyllo ships the parts every deployment needs: the engine, the SPI, adapters for widely used systems, fakes for tests, and tested example playbooks in the usage docs. A deployment's own Sources, tools, playbooks and configuration belong to its application.
- **Small steps.** Each milestone is built in reviewable slices; the design is corrected in the same change whenever code shows it is unclear or wrong.

## Done

| # | Milestone | Contents |
|---|---|---|
| M0 | **Walking skeleton** | The functional core: Trigger → Thread → Gate → Match → Ticket → Assignment → Report as `decide(state, command, env)`; a minimal `createFramework`; `@fyllo-agent/testing` with an in-memory store, a fake runtime, a CLI Source, an example playbook and a scenario harness. |
| M1 | **Durable core and the model loop** | Stores on SQLite and PostgreSQL with the contract suite; the effect queue with retries, backoff, `Later` and parking; the outbox and message ledger; the engine lease with fencing; recovery on start; runtime-error retries; the disposition log; the protocol tools `report`, `ack`, `handback`, `read`; prompt assembly; `ModelClient`, `loopRuntime` and the scripted model; `@fyllo-agent/runtime-ai-sdk`. Crash tests kill a real process. |
| M2 | **GitHub issues and `observe` mode** | `definePlaybook`; Source state (`SourceContext.state`, `Tx.kv`); the queries `fyllo.decisions` and `fyllo.trigger`; `@fyllo-agent/source-github` for issues (reconcile polling, webhook nudges, idempotent comments, token and GitHub App auth) with a fake GitHub; an example `bugfix` playbook in the usage docs, run against the fake. `pnpm pack:vendor` packs a build for installing without a registry. |

Two M1 live checks are still to run: the Postgres store against a real server (`FYLLO_PG_URL`), and the model client against a real endpoint.

## To v1

| # | Milestone | Contents | Done when |
|---|---|---|---|
| M3 | **Tools and workspaces** | `ToolDefinition`, `ToolContext` and `toolInput()`; one schema for the model and the guard (Standard Schema with Standard JSON Schema, [02](02-spi.md#tools)); a playbook's `tools`, `builtinTools` and `workspace`, checked at startup. The guard with risk levels: `auto` and `deny` (`approve` comes in M7, and a playbook that uses it is refused until then); unknown risk means `irreversible`. Tool results capped with read pointers; secret values redacted from tool results and outgoing messages. Tool names checked at startup; the default action policy; the tool call ledger (`ticket/<id>/tool/<n>`). The `WorkspaceProvider` SPI with the tools a workspace brings, `prepare_workspace` and `release` (keep or destroy by outcome), ticket short names; `@fyllo-agent/workspace-git`: a mirror per repository on the host, a checkout (a clone of the mirror) per ticket in its own container (or `isolation: 'none'` for tests and trials), optionally with docker compose run host-side, its file and command tools, credentials from a host-side function, no secrets in the workspace; containers through the `docker` CLI and whatever endpoint the host is configured for, and the usage guide explains why access to it is root-equivalent ([02](02-spi.md#workspace)). `Source.read` and `source/<id>/<ref>` resources. The GitHub host tools in `@fyllo-agent/source-github`: push a branch, open and update a pull request, search issues (no comment tool: people are answered through the outbox, v0.27). | The [06](06-scenario-bugfix.md) walkthrough from accept to `pr_open` runs as a scenario test: fake GitHub, scripted model, a real git workspace. Constraint tests: a workspace holds no secrets; a secret never reaches the model or a message; a tool that can't classify its arguments is `irreversible`. Live check: one run against a real model and a repository created for the check. |
| M4 | **The router** | The router session and its tools `route`, `reply`, `read`, `ticket_note`, `request_status`; candidate cards; one routing decision per Thread with batching; the delivery deadline and `unavailable`; rotation with a state digest; `roles.router`. | Candidate matches (a mention on an issue) and handed-back Triggers that match no single playbook are routed in scenario tests with a scripted router. Constraint tests: every `route` item is validated on its own; `accept` needs a playbook from the card or the catalog; `attach` needs an explicit reference; the router has no shell and no write tools. |
| M5 | **The full ticket lifecycle** | `endOn`; pull requests, reviews and CI checks in the GitHub Source; `owner` Subscriptions on threads the work creates (its PR); a `report` or `ack` message that replies on one of the ticket's threads or under a Trigger (a review comment) through the outbox; `follow_thread`, `unfollow_thread` and `Source.follow`; Subscription expiry. Resuming an ended Ticket on a person's message, with the Mandate revalidated; versioning (instructions and stages by the Mandate's version, guardrails current, `policy_changed`). Limits (`maxTurns`, `maxCostUsd`, `maxDurationMs`, `stallMs`), `maxOpenTickets` and the daily spend cap; the scheduler: slots, reserved `human` and `urgent` slots, priority lanes and queue order; a model per playbook. The deterministic watchdog: stall, loop, budget, duration, Source and router health as Attention. Pause, stop and the kill switch. `SourceContext.every`, `followedThreads` and `health`. The message prefix and the cross-Source privacy rule. The ticket ledger feeds the attention metrics (below). | The whole [06](06-scenario-bugfix.md) walkthrough runs as a scenario test, including the merged pull request ending the Ticket and a later comment resuming it. Constraint tests: a bot or system never resumes an ended Ticket; a stranger's comment never authorizes work; a message never exceeds `maxWords`; reaching a limit interrupts the turn and blocks the Ticket; a person's message always finds a slot. |
| M6 | **Incident groundwork** | Correlation (`correlate`, links across Threads and Sources); hooks `onAccept`, `onStage`, `onEnd` as durable effects with `HookContext`; the framework's HTTP server (`SourceContext.http`) for webhooks and interactive callbacks; `@fyllo-agent/source-alertmanager`; a workspace without a shell, for host-side read tools only; the Source SPI parts interactive messages need (`OutboundMessage.actions`, `TriggerInput.approval`); a fake chat Source in `@fyllo-agent/testing` (chat adapters follow after v1); an example incident playbook in the usage docs. | Step A of [07](07-scenario-incident.md) (investigate only) runs as a scenario test with fake alerts and a fake chat Source: an alert storm becomes one Ticket; the hooks gather and write fixed context; the incident reaches its diagnosis through read tools. |
| M7 | **Approvals and linking** | The Approval lifecycle: the stored call, approval requests with `describeAction`, approver identity per Source, expiry, withdrawal on stop, `execute_action` run by the framework, the result as an Input, audit; `approve` in `ActionPolicy`, `autoAllow`, stage approvals, `maxApprovalsPending`, `needs_person/approval`. `spawn_ticket` with a derived Mandate, parent and child links, the child's end delivered to the parent. | Steps B and C of [07](07-scenario-incident.md) and the incident → bug fix link run as scenario tests. Constraint tests from [05](05-safety.md): an action never runs without approval; an approved action runs with exactly the approved arguments; a denied or expired one never runs; the agent can't approve its own request; a child never gets more authority than its parent. |
| v1 | **Release** | The usage guides the usage docs list as planned (getting started, concepts, connecting a system, giving workers tools, running in production) and the API reference for every package; the open questions below settled; all packages released together as `0.1.0`, through a registry or as packed builds (`pnpm pack:vendor`). | Everything above, the M1 live checks run, and one live run of the [06](06-scenario-bugfix.md) walkthrough with a real model. |

## After v1

Not in v1, and planned only once applications built on v1 show what they need:

- A panel as an optional package (`@fyllo-agent/web-ui`, name not final), once the problems it must solve are written down, and an admin API beside it.
- An LLM watchdog as an ordinary playbook driven by a timer Source.
- Router rotation tuning; correlation by dependency graph.
- More Sources (chat adapters, wikis, issue trackers, meeting transcripts) and the playbooks that use them.
- Resuming worker sessions from stored transcripts (`resume`); several active engines.

## Testing strategy

| Level | What | How |
|---|---|---|
| Core unit tests | Every domain rule: dedup, fan-out, ownership, gate, match, mode, stage validation, approval binding, resume revalidation, scheduling order | Pure functions: `decide(state, command, env)`; table-driven tests; no mocks |
| Store contract | Documents, decision listing, key-value, effect queue (coalescing, ordering, parking), lease and fencing, crash between commit and dispatch | The contract suite in `@fyllo-agent/testing/contract`, run against every Store, on real SQLite and PostgreSQL |
| Loop helper | Guard before every tool call, steering between steps, interrupt, budgets | A scripted `ModelClient` returns fixed steps; no tokens |
| Model client contract | Tool-call round trip, usage, abort, error classification | The contract suite against `runtime-ai-sdk` with a fake server; a live check before each release or AI SDK upgrade |
| Source contract | Stable ids across refetch, own identity dropped, idempotent `send`, `gone` | Each Source package tests against its fake system (the fake GitHub, a fake Alertmanager, the fake chat Source) |
| Scenario tests | The walkthroughs in 06 and 07 | The `@fyllo-agent/testing` harness: scripted Sources emit Triggers; the fake runtime or a scripted model plays the worker and the router; assert dispositions, messages sent and the ticket timeline |
| Constraint tests | Things that must never happen (listed per milestone above) | One test per rule in [05](05-safety.md) |
| Live checks | Adapters against the real systems they wrap | Opt-in tests started by a person with credentials in environment variables; never in `pnpm check` |
| Replay | Real behaviour without real side effects | Recorded Triggers (with consent) replayed against a build in `observe` mode; the decisions diffed |

The fake runtime and the scripted model matter most. They make every engine behaviour testable without an LLM, so changes to the core stay cheap.

## Measuring what the design claims

DeepSeek's paper reported completion times but not attention, the thing the design is meant to save. From M5 on, the ticket ledger and the Observers carry what an application needs to measure it:

- Messages sent to people per ticket, and per ticket outcome
- Questions asked per ticket; time until a person answers
- Human interventions (stop, retry, takeover) per ticket
- Cost per completed ticket, by playbook
- Time from Trigger to the first useful result

## Open questions

Only questions whose answer changes the framework's code. Questions a deployment answers (which model, which chat tool, which container daemon) are application decisions; the SPI leaves room for each. Settled: how a tool's schema reaches the model (v0.16, [02](02-spi.md#tools)).

| # | Question | Affects |
|---|---|---|
| 1 | Should correlation also group by a dependency graph (two services alerting because of a shared database)? v1 correlates by key only ([07](07-scenario-incident.md#edge-cases-to-decide-while-building)). | After v1 |

## Where to look in DeepSeek's prototype

Paths are relative to a clone of https://github.com/deepseek-ai/dsh-superagent-prototype.

| Part of this design | DeepSeek reference | Notes |
|---|---|---|
| Functional core, single writer | `src/core/engine.ts`, `src/core/ports.ts` | Same idea; they use a synchronous core with SQLite |
| Intake, fan-out, follow-up ownership | `src/core/intake.ts`, `docs/002-authorization.md` | Their ownership rules are richer; v1 simplifies |
| Evaluation batching, deadlines | `src/core/evals.ts` | Deadline from delivery; requeue twice, then `unavailable` (M4) |
| Tickets, mandates, resume | `src/core/tickets.ts`, `docs/001-domain.md` | Resume revalidation (M5) |
| Effect queue | `src/app/effects.ts` | The piece most worth copying |
| Outbox, ordered messages | `src/app/outbox.ts` | |
| Store | `src/app/store.ts` | node:sqlite, WAL, JSON blobs + generated columns |
| Worker sessions, slots, retries | `src/executor/dsh.ts` | Slot reservation for human follow-ups (M5) |
| Tool surfaces | `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Router vs worker tools (M3, M4) |
| Context caps and read pointers | `src/executor/dsh.ts` (`capped`), `src/app/notices.ts`, `src/app/resources.ts` | |
| Prompts | `prompts/dispatch.md`, `prompts/worker.md`, `prompts/admission.md`, `prompts/team/*.md` | Read `dispatch.md` in full before writing the router prompt (M4) |
| Health | `src/app/retry-health.ts`, `docs/003-execution.md` | Deterministic only, as in v1 (M5) |

## What this design adds beyond DeepSeek's prototype

| Addition | Why |
|---|---|
| Runtime-agnostic SPI with capabilities | Their code is tied to DeepSeek Harness |
| Playbooks with stages, evidence, approvals, hooks | Their "rules" are prompt text; nothing enforces process |
| Deterministic `start` without the router | Cheaper; most structured events don't need LLM routing |
| Risk levels and argument-bound, framework-executed approvals | Needed for live systems (incidents); their only actions are reviewable PRs |
| Correlation windows and priority lanes | Alert storms and urgency |
| Host-side tools; no secrets in workspaces | Their workers share the operator's OS user and tokens |
| Router rotation with a state digest | Their router is one session bounded only by compaction |
| Budgets and loop detection | They have none |
| Attention metrics | Their evaluation does not measure the thing the design optimizes |
