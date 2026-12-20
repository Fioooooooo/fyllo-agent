# 01 Domain model

> These are the target domain rules. See [current domain types](../usage/reference/core/domain.md) for what the engine records today. In particular, recovering an open Ticket is not resuming an ended one.

This document names the framework's concepts and the rules each one keeps. Code, tool names, prompts and later documents use these terms and no others. It builds on [00 Overview](00-overview.md).

## Flow

```mermaid
flowchart LR
  S[Source] -->|Trigger| TH[Thread]
  TH -->|fan-out to subscribers| K[Ticket]
  TH -->|unowned trigger| G[Gate]
  G -->|admitted| M[Playbook match]
  M -->|start| K
  M -->|candidate| R[Router]
  R -->|accept / attach / ignore / stop| K
  K -->|Assignment| WK[Worker session]
  WK -->|Report, tool calls| K
  K -->|Approval request| P[Person]
  K -->|messages via Channel| S
```

A Trigger always lands in its Threads first. If a live Ticket subscribes to a Thread, the Trigger is delivered to that Ticket as an Input. A person's message delivered this way belongs to that Ticket and needs no new decision. Every other Trigger goes through the Gate, then playbook matching, and, only if needed, the Router.

## Concepts

The concepts come in two levels. An application builds the first: each is an SPI interface or a definition it hands to `createFramework`. Fyllo creates and keeps the second while it runs; an application sees them but never implements them.

### What an application builds

| Concept | Definition | Rules it keeps |
|---|---|---|
| **Source** | An implementation of the `Source` interface: a stream of events plus a way to write back | Holds its own read position. Drops its own bot's messages. Decides which Threads a Trigger belongs to and which Channel addresses replies go to. Gives each event a stable id. |
| **Gate** | A deterministic function: does this Trigger's actor have authority, and how much? | Pure code. No LLM. Output: `explicit`, `inferred` or `none` with a reason. |
| **Playbook** | An application-defined kind of work: what starts it, instructions, tools, kits, stages, approvals, limits | Versioned. The engine enforces everything in it except the free-text instructions. See [03](03-playbooks.md). |
| **Tool** | An action a worker can take: a `ToolDefinition` with an input schema and a risk level (`read`, `draft`, `reversible`, `irreversible`) | Names are unique per Worker. Runs host-side, in the framework process, so credentials stay out of the model's context. Every call goes through the same binding: argument validation, risk and action policy, the tool call ledger, redaction. The protocol tools (`report`, `ack`, `handback`, `read`) belong to core and are never replaced. See [02](02-spi.md#tools). |
| **Workspace** | Where a Ticket's worker works: a repository checkout, read-only access to logs. Made by the `WorkspaceProvider` that the playbook's `workspace` names | One per Ticket. Prepared before the worker starts; released when the Ticket ends (destroyed on `done`, `dropped`, `closed`; kept on `failed`, `stopped`). Brings its own tools and may have a Sandbox. Never holds credentials. See [02](02-spi.md#workspace). |
| **AgentRuntime** | Runs agent sessions on a model. Core's `loopRuntime` is one, built on a `ModelClient` (`@fyllo-agent/runtime-ai-sdk`) | A small required core plus optional capabilities. Delivering a message is idempotent on its id. Its events become engine commands. See [02](02-spi.md#agentruntime). |
| **Store** | Where Fyllo keeps its state (`@fyllo-agent/store-sqlite`) | Domain changes and their Effects commit in one transaction. One active engine per store, held by a lease. See [02](02-spi.md#store). |

### What Fyllo creates

| Concept | Definition | Rules it keeps |
|---|---|---|
| **Trigger** | One immutable event: kind, actor, text, structured data, threads, reply addresses | Its id is unique within its Source. Receiving the same id twice is a no-op. Never edited after it is stored. |
| **Actor** | Who caused a Trigger: `human`, `bot` or `system` (e.g. monitoring) | Identities are per Source and never mapped across Sources by the framework. Cross-source identity is prompt or skill text. |
| **Thread** | Triggers in time order that belong together, as the Source defines | At most one routing decision runs on a Thread at a time. Triggers arriving meanwhile join the next batch. Holds its Subscriptions. |
| **Channel** | The write side of a Thread (comment on the issue, reply in the chat topic) | Messages to one Channel for one Ticket go out in order. |
| **Match** | A playbook's decision for an admitted Trigger: `start`, `candidate` or `no` | `start` creates a Ticket without the Router. `candidate` asks the Router. |
| **Router** | One long-lived LLM session that routes candidates and handed-back messages | Only routes. Never does technical work. Has no shell. Its decisions are validated by the engine. |
| **Decision** | The recorded outcome for a Trigger batch: `accept`, `attach`, `ignore`, `stop`, `unavailable`, `would_accept` (observe mode) | Every Trigger that is not fanned out ends with exactly one Decision. |
| **Mandate** | What an accept grants: playbook id and version, strength, actor, matched-by (`playbook` or `router`), and scope text | Immutable. Re-checked against current configuration before an ended Ticket resumes. |
| **Ticket** | One unit of authorized work following one playbook | Created only by an accept. Holds its Mandate, Subscriptions' targets, Inputs, Reports, Evidence, Approvals, current Stage, and parent/child links. |
| **Stage** | A playbook milestone the Ticket is in | Changes only through a validated Report: an allowed transition, with required evidence. |
| **Assignment** | The binding of a Ticket to one worker session | `pending → running → ended`. A Ticket has several over time (retry, restart). |
| **Input** | Something delivered to a worker: a fanned-out Trigger, an approval result, an action result, a note | Stored before delivery. Marked consumed when the runtime reports it. Never delivered twice to the same Assignment. |
| **Report** | A worker's structured statement: `progress`, `ready`, `blocked`, `failed`, `dropped`, plus stage, evidence, an optional message to people, an optional question | The only way a worker changes its Ticket's state. `ready` means the work waits for a person (review, merge, a decision on a result); work that needs no person reports `progress` or moves to a terminal stage. |
| **Evidence** | A named artifact attached to a Ticket (repro log, test result, query output, root cause) | Required evidence names come from the stage spec. Stored or linked, never only in a transcript. |
| **Subscription** | A many-to-many link between Tickets and Threads, of kind `owner` or `context` | A Trigger on a subscribed Thread is delivered to every live subscribing Ticket. A human Trigger on an `owner` Thread belongs to that Ticket and can resume it; on a `context` Thread it is delivered and still goes through the Gate. `owner` comes from the accept, correlation, and threads the work itself creates (its PR); `follow_thread` adds `context`. A subscription grants context, never authority. |
| **Approval** | A request for a person's decision on a specific action (exact tool + arguments) or stage transition | Bound to those exact arguments. Only approvers allowed by the playbook can decide. Has a timeout. The framework executes the approved action itself. |
| **Attention** | Anything waiting on a person: a question, an approval, a review, a blocked or failed ticket, an effect of the ticket that failed | What the panel and notifications show first. |
| **Effect** | A durable side effect queued in the same transaction as the decision that caused it | Retried with backoff. Idempotent by `(kind, key)`. A failure that won't go away is recorded on its Ticket as Attention. See [04](04-engine.md#durability-the-effect-queue). |

## The nine questions and Fyllo's answers

Almost every detail of the design answers one of these questions for some case. When a new case comes up, find the question it belongs to first.

| # | Question | Fyllo's answer |
|---|---|---|
| 1 | **Identity:** what is one event; what if it arrives twice? | The Source gives a stable Trigger id. A duplicate id is ignored. |
| 2 | **Grouping:** which events belong together? | The Source assigns Threads. A playbook may also **correlate** Triggers across Threads into one Ticket within a time window (alert storms). |
| 3 | **Ownership:** new work, or part of existing work? | Subscribed Thread → delivered to that Ticket; a human Trigger on an `owner` Thread belongs to it. A worker can hand a message back. Unowned → Gate → Match → Router. |
| 4 | **Authority:** who may start work, and how much? | Gate (allowlists per Source; system sources such as monitoring are `inferred`) + playbook mode (`off`/`observe`/`auto`) + action risk levels and approvals ([05](05-safety.md)). |
| 5 | **Lifecycle:** when is work done; what can wake it? | Terminal stage, a playbook end rule (e.g. PR merged), `dropped`, or a stop. An ended Ticket can resume on a human message on an `owner` Thread if its Mandate still holds. Bots and systems never resume it. |
| 6 | **Durability:** crash between deciding and doing? | Decision and effects commit in one transaction. Effects run after commit and retry. Recovery notes on restart. |
| 7 | **Concurrency:** what runs in parallel, what in order? | One routing decision per Thread at a time. Worker slots with priority lanes. Per-Ticket-per-Channel message order. |
| 8 | **Communication:** when do we talk to people, and where? | Acknowledgement (if the playbook wants one), result, question, approval request, failure. Always in the originating conversation. Length limits enforced in code. |
| 9 | **Context:** what does each agent see? | Cards with size caps plus `read` pointers to the rest. The router sees catalogs and summaries, never transcripts by default. |

## State machines

### Ticket

`status` is the lifecycle. `activity` is derived and drives the panel. `stage` is the playbook milestone.

```mermaid
stateDiagram-v2
  [*] --> open: accept
  open --> ended: terminal stage / end rule / dropped / stopped / failed (give up)
  ended --> open: human message on owner Thread (Mandate revalidated, not stopped)
  ended --> [*]
```

Ended outcomes: `done`, `dropped`, `stopped` (by a person), `failed`, `closed` (by an end rule, e.g. PR closed without merge).

Derived `activity`. The first matching row wins:

| Activity | Condition |
|---|---|
| `needs_person/approval` | An Approval is pending |
| `needs_person/blocked` | The latest Assignment ended with `limit_exceeded`. A new Input does not reset the limit. |
| `needs_person/blocked` | One of the Ticket's effects failed and is unresolved ([04](04-engine.md#durability-the-effect-queue)), and no human Input has arrived since. Checked before answer and review: the person may never have received the question or result |
| `needs_person/answer` | The latest Report has an open question |
| `needs_person/review` | The latest Report is `ready` and no human Input has arrived since |
| `needs_person/blocked` | The latest Report is `blocked` or `failed` and no human Input has arrived since |
| `idle` | The pending Assignment waits for the next Input (after a host restart) |
| `queued` | No running Assignment and waiting for a slot |
| `idle` | The worker ended its turn without open work and is waiting for a Trigger |
| `working` | Otherwise |

### Assignment

`pending → running → ended(reason)`. A `pending` Assignment launches when a Worker slot is available, or, after a host restart while the worker was idle with no unread work, when the next Input arrives. Reasons: `ticket_ended`, `retry`, `host_restart`, `limit_exceeded`, `stopped`. Only the engine ends an Assignment. A runtime error ends the turn. A transient error ends the Assignment with `retry` and starts a new one in a fresh session, with a recovery note naming the error in its assignment card, after 10 s, and 20 s for a second retry in a row. A third transient error in a row, or a permanent one, ends the Ticket as `failed` and posts a short failure message to its channels (the error itself is recorded on the Assignment, not shown to people).

### Approval

`pending → approved | denied | expired | withdrawn`. `approved` queues an `execute_action` effect with the stored arguments. Every outcome is delivered to the worker as an Input.

## Identifiers

| Id | Format | Example |
|---|---|---|
| Source instance | app-chosen | `github-main`, `alerts-prod` |
| Trigger | `<source>:<source-local id>` | `github-main:issue-comment/1876543` |
| Thread | `<source>:<local thread id>` | `github-main:org/repo#123`, `alerts-prod:fp/3f9a…` |
| Ticket | ULID | `01JEX…`; short name `bugfix-null-pointer-on-login-7k2qpx` for directories, branches and project names. The short name is `<playbook>-<up to 4 title words, 24 chars>-<last 6 chars of the id>`: lowercase ASCII, at most 48 chars, `^[a-z0-9][a-z0-9-]*$`. It is set when the Ticket is created, on `TicketInfo.shortName`. Its title is the origin Trigger's `title`, or the first line of its text ([02](02-spi.md#source)) |
| Effect | `(kind, key)` | `(send_message, <message id>)` |

## Deferred or rejected

| Concept | Status | Reason |
|---|---|---|
| Cross-source identity mapping | Rejected | Prompt or skill text, as in DeepSeek |
| Waiting conditions in the engine ("if no response in 2 h…") | Rejected | A timer Source produces a Trigger; the engine never waits |
| LLM-judged follow-up ownership rules beyond handback | Deferred | For now: deliver to the subscribed worker; it may hand back |
| Per-cell admission tables (DeepSeek) | Deferred | For now, the Gate uses allowlists + actor kind |
| Worker-to-worker messaging | Deferred | For now: through Subscriptions, router notes, and parent/child Tickets |
| Long-term memory store | Deferred | Tickets, Threads and Evidence are the memory for now |
| Speculative execution | Deferred | `observe` mode covers the safe half |
