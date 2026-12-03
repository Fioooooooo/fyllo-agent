# 08 Roadmap

Milestones, testing strategy, open questions, and where to look in DeepSeek's prototype for each part. It builds on all earlier documents.

## Principle: build the framework through the scenarios

Design the SPI against real use, not in the abstract. Each milestone ships something a team can see, and everything generic moves into `@fyllo-agent/core`. Expect the interfaces in [02](02-spi.md) to change until both scenarios run on them.

## Milestones

| # | Milestone | Contents | Done when |
|---|---|---|---|
| M0 | **Walking skeleton** (1–2 weeks) | `@fyllo-agent/core` functional core: Trigger → Thread → Gate → Match → Ticket → Assignment → Report, plus a minimal `createFramework` shell (one command queue, effects run after commit, no retries, recovery or lease yet). `@fyllo-agent/testing`: in-memory store, **fake runtime** (scripted turns), CLI Source (type a message, see replies). One toy playbook. | A scripted scenario runs end to end in a unit test, with no tokens |
| M1 | **Durable core + first real runtime** | Store on SQLite, then Postgres. Effect queue and outbox. Recovery. Protocol tools. Prompt assembly. Loop helper and `ModelClient`; `@fyllo-agent/runtime-ai-sdk` configured for the model you're allowed to use. Disposition log. | Kill the process mid-turn; on restart the ticket recovers with a recovery note and nothing is sent twice |
| M2 | **Bug fix in observe mode** | In three parts (see below). GitHub Source, an example `bugfix` playbook in `observe`, the decision listing; a first application on Fyllo running against Fyllo's own repository; then the `git+compose` workspace and GitHub host tools. No router and no panel. | A week of real issues produces `would_accept` decisions that the team agrees with (first: the issues filed against Fyllo itself) |
| M3 | **Bug fix in auto** | Stages + evidence validation, `endOn`, subscriptions across issue and PR, handback, limits, stall/loop detection. | PRs that reviewers merge with only small changes |
| M4 | **Incident, investigate only** | Alert Source, correlation, priority lanes, `observability` workspace, read tools, chat Source for on-call, hooks, incident log. | On-call finds the diagnoses useful in real incidents (tracked per incident) |
| M5 | **Approvals and actions** | Risk levels in the guard, Approval lifecycle, interactive approval cards, framework-executed actions, audit. | Approved rollbacks/restarts run exactly as approved; denied ones never run (tested) |
| M6 | **Linking** | `spawn_ticket`, parent/child, the incident → bug fix flow. | An incident with a code cause produces a linked bug-fix PR |
| Later | | A panel as an optional package (`@fyllo-agent/web-ui`, name not final), once the problems it must solve are written down; the framework's own HTTP server (`SourceContext.http`) with it. Router for chat requests at scale; router rotation tuning; LLM watchdog playbook; PRD and task-breakdown playbooks; more Sources (Confluence, Jira, meeting transcripts); multi-instance engine. | |

### M1 sub-steps

Each step is reviewed and committed on its own.

1. Settle the M0 choices and the durability rules (design v0.5).
2. Durability: store contract suite; SQLite store; effect retries, backoff, `Later` and `PermanentError`; the outbox and message ledger; the engine lease.
3. Recovery on start, runtime-error retries, the stored disposition log, crash tests (one kills a real process).
4. Protocol tools `ack`, `read`, `handback`; prompt assembly in sections.
5. `ModelClient`, the loop helper, a scripted `ModelClient`, the `ModelClient` contract suite.
6. `@fyllo-agent/runtime-ai-sdk`.
7. `@fyllo-agent/store-postgres`.

### M2 parts

**Decision (v0.13):** Fyllo is developed against itself first. A separate private repository holds the first application built on Fyllo; it runs in Docker on a small development machine (4 cores, 4 GB) and works on the issues filed against Fyllo's repository. The framework stays generic: one repository or many is only a matter of which repositories the application's Sources watch.

1. **M2a, framework:** `definePlaybook`; `SourceContext.state` and `Tx.kv`; `fyllo.decisions` and `fyllo.trigger`; `@fyllo-agent/source-github` (polling, webhook nudges, `send`, token and GitHub App auth, a fake GitHub for tests); the usage guide "Connecting GitHub" with a tested example `bugfix` playbook. Everything tested without GitHub; a live read-only check is opt-in.
2. **M2b, the first application:** the separate repository, its `main.ts` and playbooks, a script that lists the week's decisions, a Docker image and compose file, `store-sqlite`, one ticket at a time. It runs a pinned build of Fyllo, never the checkout it works on. The week of review starts here.
3. **M2c, doing the work:** the `git+compose` `WorkspaceProvider`, the GitHub host tools, and how a tool's Standard Schema becomes the model's JSON Schema, so an explicit request ("@agent please fix this") produces a fix.

**Decision (v0.13): no router in M2.** The router is part of the design and stays so; M2 doesn't build it, and adds no stand-in for it. Triggers that need it take their designed path and wait on their Thread. M2's review covers labelled issues, which never reach the router.

**Open:** which milestone builds the router (M3 or later). M3 needs it for `candidate` matches (an issue comment that mentions the agent) and for handed-back Triggers that match no single playbook; until then those Triggers wait in their Thread's batch. A handed-back Trigger with exactly one `start` match already gets its own ticket without the router (v0.9).

## Testing strategy

| Level | What | How |
|---|---|---|
| Core unit tests | Every domain rule: dedup, fan-out, ownership, gate, match, mode, stage validation, approval binding, resume revalidation, scheduling order | Pure functions: `decide(state, command)`; table-driven tests; no mocks |
| Effect queue | Coalescing, ordering, backoff, `Later`, crash between commit and dispatch | Store adapter tests against real SQLite/Postgres |
| Loop helper | Guard before every tool call, steering between steps, interrupt, budgets, transcript and resume | A scripted `ModelClient` returns fixed steps; no tokens |
| Model client contract | Tool-call round trip, usage, abort, error classification | `@fyllo-agent/testing` contract suite against `runtime-ai-sdk`, with recorded responses; a few live calls before each release or AI SDK upgrade |
| Scenario tests | Full flows (06/07 walkthroughs) | `@fyllo-agent/testing` harness: scripted Sources emit Triggers; the fake runtime plays scripted worker turns (tool calls, reports); assert dispositions, messages sent and the ticket timeline |
| Constraint tests | Things that must never happen: an action runs without approval; an approved action runs with different arguments; a bot resumes an ended ticket; a stranger's comment authorizes work; a message exceeds `maxWords` | Dedicated tests per rule in [05](05-safety.md) |
| Replay | Real behaviour without real side effects | Record production Triggers (with consent), replay them against a build in `observe` mode, diff the decisions |
| Live evaluation | Agent quality | Track per playbook: would_accept agreement, PR merge rate, review rounds, incident diagnosis usefulness, cost per ticket, messages per ticket (attention) |

The fake runtime matters most. It makes every engine behaviour testable without an LLM, so changes to the core stay cheap.

## Measuring what the design claims

DeepSeek's paper reported completion times but not attention, the thing the design is meant to save. Track from M2 on:

- Messages sent to people per ticket, and per ticket outcome
- Questions asked per ticket; time until a person answers
- Human interventions (stop, retry, takeover) per ticket
- Cost per completed ticket, by playbook
- For incidents: time from alert to diagnosis, compared with the on-call baseline

## Open questions

| # | Question | Affects |
|---|---|---|
| 1 | Which LLMs may be used with company code and logs (external APIs, a DeepSeek/Qwen deployment, an internal gateway)? | Which AI SDK provider package and settings to use (M1); whether a harness runtime is allowed later |
| 2 | Monitoring stack: Prometheus/Alertmanager, Grafana, Zabbix, cloud monitoring? Log store? | Alert Source and read tools (M4) |
| 3 | How can the agent reach production: Kubernetes API, SSH, a cloud API, a deploy tool? Will security grant read-only access? | Observability workspace and action tools (M4–M5) |
| 4 | Can the application run in Docker for reproduction, or only in a shared test environment? **For the first application:** yes, on the development machine (v0.13). The office's answer is still open. | `git+compose` workspace (M2c) |
| 5 | Which chat tool is used for on-call and approvals (Feishu, Slack, DingTalk, WeCom)? Does it support interactive cards? | Chat Source, approval UX (M4–M5) |
| 6 | Where do incident logs go (Confluence, a wiki, an incident tool)? | `incidents.write_log` (M4) |
| 7 | ~~One repository or many?~~ **Resolved (v0.13):** the framework supports both; an application lists the repositories its Sources watch. | GitHub Source config, workspace provisioning |
| 8 | Who owns the framework's deployment and its credentials? | Safety review before M5 |
| 9 | ~~Name of the framework~~ **Resolved:** Fyllo, packages `@fyllo-agent/*` | Packages |
| 10 | Which milestone builds the router? Not M2 (v0.13). | Candidate matches and `handback` until then |
| 11 | ~~Which git platform hosts issues and PRs?~~ **Resolved (v0.13):** GitHub, through `@fyllo-agent/source-github`. | M2 Source and tools |

## Where to look in DeepSeek's prototype

Paths are relative to a clone of https://github.com/deepseek-ai/dsh-superagent-prototype.

| Part of this design | DeepSeek reference | Notes |
|---|---|---|
| Functional core, single writer | `src/core/engine.ts`, `src/core/ports.ts` | Same idea; they use a synchronous core with SQLite |
| Intake, fan-out, follow-up ownership | `src/core/intake.ts`, `docs/002-authorization.md` | Their ownership rules are richer; v1 simplifies |
| Evaluation batching, deadlines | `src/core/evals.ts` | Deadline from delivery; requeue twice, then `unavailable` |
| Tickets, mandates, resume | `src/core/tickets.ts`, `docs/001-domain.md` | |
| Effect queue | `src/app/effects.ts` | The piece most worth copying |
| Outbox, ordered messages | `src/app/outbox.ts` | |
| Store | `src/app/store.ts` | node:sqlite, WAL, JSON blobs + generated columns |
| Worker sessions, slots, retries | `src/executor/dsh.ts` | Slot reservation for human follow-ups |
| Tool surfaces | `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Router vs worker tools |
| Context caps and read pointers | `src/executor/dsh.ts` (`capped`), `src/app/notices.ts`, `src/app/resources.ts` | |
| Prompts | `prompts/dispatch.md`, `prompts/worker.md`, `prompts/admission.md`, `prompts/team/*.md` | Worth reading in full before writing the base prompt |
| Health | `src/app/retry-health.ts`, `docs/003-execution.md` | Deterministic only, as in v1 |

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
