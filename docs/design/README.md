# Fyllo: technical design

Fyllo is a runtime-agnostic Node.js framework for building "super-agent" systems. A thin **router** and many isolated **workers** act on events from any system that implements the framework's interfaces. The design takes the ideas in DeepSeek's Super-agent research (the report `deepseek-superagent-report.md`, kept outside this repo in `~/work/superagent-research/`) and generalizes them into a library. Applications are built on top of it.

**Status:** draft v0.12 (2026-12-02). v0.12: the Postgres lease is a row with an expiry on the database server's clock, fenced by `FOR SHARE` in SERIALIZABLE transactions that retry on serialization failures; not an advisory lock ([02](02-spi.md#store)). v0.11: the AI SDK adapter, checked against `ai` 7: two system messages (stable, then context), effort as `reasoning`, invalid tool calls answered by the loop, and its error classes ([02](02-spi.md#model-clients-and-the-loop-helper)). v0.10: `ModelClient` takes prompt sections (`system`, `context`) instead of a string, with Fyllo's `ModelMessage` and `ModelToolSchema`; the M1 loop helper: steering, guard, `maxSteps`, error classes, in-memory transcripts (`resume: false`); the `ModelClient` contract suite and its scenarios ([02](02-spi.md#model-clients-and-the-loop-helper)). v0.9: prompt assembly: `SessionSpec.system` holds the stable sections and `SessionSpec.context()` renders the stage and policy sections before every model request; cards and Inputs carry `read` pointers ([04](04-engine.md#prompt-assembly), [02](02-spi.md)); a worker `read`s only its own ticket's world, and everything else is `not_found`; `ack` acknowledges a person's request at most once, the origin only when the playbook's `ack` is `worker`; a handed-back Trigger passes to the next owner of its Thread, or goes through Gate and Match again ([04](04-engine.md#workers)). v0.8: runtime errors: a transient error gets a new Assignment in a fresh session after 10 s, then 20 s; the next error, or a permanent one, fails the Ticket and tells people ([01](01-domain-model.md#assignment)). v0.7: on restart, a worker that was idle is relaunched only when its next Input arrives (an Assignment can wait for an Input); effects can carry `notBefore` ([04](04-engine.md#recovery)). v0.6: an effect failure is resolved when the effect later succeeds (`EffectRecovered`), and it shows before questions and reviews in the derived activity ([01](01-domain-model.md#ticket), [04](04-engine.md#durability-the-effect-queue)). v0.5: settles the M0 choices (session closes at turn end, `ready` means review, no `GateContext.sourceConfig`, model resolution order, word counting) and the durability rules for M1: effect failures and Attention, parked effects release their `orderKey`, the engine lease with fencing, the message ledger and the duplicate-message rule, the document codec ([02](02-spi.md), [04](04-engine.md#durability-the-effect-queue)). v0.4: `decide(state, command, env)` with time and ids in `env`, a plain state snapshot, document upserts and a `reply` for tool-call commands ([04](04-engine.md#the-cores-signature)); Subscriptions are `owner` or `context` ([01](01-domain-model.md#concepts)); tool inputs use Standard Schema instead of Zod ([02](02-spi.md#tools)); M0 includes a minimal shell ([08](08-roadmap.md)). v0.3: LLM access goes through a `ModelClient` interface and one AI SDK adapter package ([02](02-spi.md#model-clients-and-the-loop-helper)). v0.2: named the framework. M0 is implemented. Each **Decision** in these docs is a proposal; **Open** marks a question that is still unresolved.

## Read in order

Each document uses only concepts from the ones before it.

| # | Document | Contents |
|---|---|---|
| 00 | [Overview](00-overview.md) | Goals, non-goals, principles, v1 scope, architecture at a glance |
| 01 | [Domain model](01-domain-model.md) | Concepts, the rules each one keeps, state machines |
| 02 | [SPI](02-spi.md) | The interfaces applications implement, and package layout |
| 03 | [Playbooks](03-playbooks.md) | How applications define work: matching, stages, evidence, approvals, hooks |
| 04 | [Engine](04-engine.md) | How the framework runs: event flow, router, workers, durability, recovery, context |
| 05 | [Safety](05-safety.md) | Authority, action risk levels, approvals, credentials, isolation, budgets |
| 06 | [Scenario: bug fix](06-scenario-bugfix.md) | GitHub issue → reproduce → fix → PR |
| 07 | [Scenario: incident](07-scenario-incident.md) | Monitoring alert → investigate → remediate → incident log |
| 08 | [Roadmap](08-roadmap.md) | Milestones, testing strategy, open questions, mapping to DeepSeek's code |

## Naming

The framework is called **Fyllo**. Packages are published under the `@fyllo-agent/*` scope (`@fyllo-agent/core`, `@fyllo-agent/testing`, adapters as `@fyllo-agent/<kind>-<name>`); see [02](02-spi.md#packages). The name is invented and has no meaning of its own. How to pronounce it is not decided yet.
