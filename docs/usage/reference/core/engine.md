# Engine core

[Core reference](../core.md) · `@fyllo-agent/core`

`decide` returns a `Transition`: `Changes`, effects, events and an optional `Reply`. `CoreConfig` supplies the Gate and Playbooks. Its optional pure `scan(text) → { text, matches }` redacts secrets before the engine cuts titles, outgoing messages and recovery summaries. The framework sets it automatically; a `send_message` payload can include the `redactions` count for logging at send time. `CommandType` and `EffectKind` name the command and effect variants.

You don't call these to build an application: `createFramework` runs them. They are exported for store adapters, replay tools and tests.

```ts
import { decide, type State, type Command, type Env } from '@fyllo-agent/core';

const transition = decide(state, command, env);
// transition.changes  → whole documents to upsert (triggers, threads, tickets, decisions, dispositions, tool calls)
// transition.effects  → side effects to run after commit
// transition.events   → DomainEvents for observers
// transition.reply    → the answer for the caller (e.g. receive: 'accepted' | 'duplicate')
```

- `decide` is pure: no I/O, and the same `state`, `command` and `env` always give the same transition. It never mutates `state`.
- `State` is `{ config: { gate, playbooks }, triggers, threads, tickets, dispositions }`, a snapshot holding what the command needs. A record missing from a map is treated as not existing.
- `Env` is `{ now: Date; newId(): string }`.
- `Command`: `Receive`, `RouterDelivered`, `RouterDecided`, `RouterFinished`, `AssignmentStarted`, `TurnStarted`, `TurnEnded`, `TurnStalled`, `InputConsumed`, `WorkerReported`, `HandedBack`, `ThreadFollowed`, `ThreadUnfollowed`, `WorkerAcked`, `RuntimeError`, `Recover`, `MessageSent`, `EffectFailed`, `EffectRecovered`, `ToolCallStarted`, `ToolCallEnded`, `WorkspacePrepared`, `WorkspaceReleased`.
- `parseReportInput(args)` checks untrusted `report` arguments; `reportInputSchema` is their JSON Schema.
- `Effect` kinds: `prepare_workspace`, `launch`, `deliver_input`, `send_message`, `close_session`, `release_workspace`, `router_relay`. Each has a `key` (idempotency, unique per kind) and an optional `orderKey` (effects with the same `orderKey` run in order). `prepare_workspace`, `launch`, `deliver_input`, `close_session` and `release_workspace` of one ticket share the `orderKey` `<ticket>:session`. A stalled turn after a terminal report is interrupted without waiting behind its own Workspace release. An optional `notBefore` delays an effect; stores save it as `dueAt`.

## What `Receive` does

1. Ignores a duplicate id. A Trigger's id and threads must start with `<source>:`; nothing checks it.
2. Stores the Trigger and appends it to its Threads.
3. Records one Input per subscribed open Ticket, even if several Threads match. Runs [`endOn`](../../writing-a-playbook.md#ending-and-resuming-a-ticket) before notifying each Worker. A human Trigger belongs to the first open owner. An owned Trigger stops here.
4. Runs the Gate. `none` → Decision `ignore`. For an admitted human follow-up, try ended owners in subscription order. The first to pass the [resume checks](../../writing-a-playbook.md#ending-and-resuming-a-ticket) claims the Trigger; the disposition records both `admission` and `ownedBy`, without a new Decision.
5. Runs every Playbook's `match`. A single `start` wins even with other candidates. An ambiguous match queues `router_relay` and sets `disposition.routing`. For inferred starts the engine applies `mode` (see [Writing a playbook](../../writing-a-playbook.md#matching)).
6. On accept: creates the Ticket (stage = `initialStage`, its `shortName`, an `owner` Subscription on the primary Thread, a pending Assignment, and `workspace: { kind }` when the playbook has one), posts the template acknowledgement if configured, and queues `prepare_workspace` (with a workspace) and `launch`.

## Routing

One Router session handles one Trigger per turn. Its system prompt contains the base rules, optional `prompt.team` and the Playbook catalog. A candidate card carries the Trigger preview, recent messages, candidate Playbooks, Tickets on the Thread and any handback. The only tool is `route`:

```json
{ "decisions": [{ "triggerId": "cli:line-1", "kind": "accept", "playbook": "echo", "reason": "Echo requested" }] }
```

- `RouterDelivered` records the attempt and a 120 s deadline on the relay. All relays share the `router` order key.
- `RouterDecided` accepts one decision for the current Trigger. Both `accept` and `ignore` require a reason. Accept needs a candidate Playbook and can give a title and a note of up to 30 words. The engine enforces the original Admission and Playbook mode and updates the disposition. Rejected calls can be corrected during the turn.
- `RouterFinished` advances the Thread's batch. A runtime failure or turn ending without a valid decision records `unavailable`. On timeout the engine retries an undecided card once in a fresh session, then records `unavailable`. A committed decision survives a restart and is not repeated.

## What the worker commands do

| Command | Effect on the Ticket |
|---|---|
| `AssignmentStarted` | Pending Assignment → running, in its first turn; Inputs that arrived meanwhile are delivered after the card, which includes any recovery note |
| `RuntimeError` | The turn failed. Transient: the Assignment ends with `retry` (and `error`), the session is closed, and a new Assignment launches in a fresh session after 10 s (20 s for the second retry in a row) with a recovery note. A third transient error in a row, or a permanent one: the Ticket ends `failed` and people get a short failure message |
| `Recover` | The running Assignment ends with `host_restart`; a new one gets a recovery note and launches now (worker was mid-turn or has unread Inputs) or when the next Input arrives (worker was idle). Tool calls still `running` become `interrupted`, and the note names them |
| `ToolCallStarted` / `ToolCallEnded` | `{ ticket, tool, args, risk? }` numbers a host tool call in `toolCalls` as `running` and writes its record (reply `{ type: 'tool_call', n }`); `{ ticket, n, outcome, risk?, args, issues?, text?, data? }` sets the outcome, duration and length and writes the full record, the text cut at 1,000,000 characters. Ended tickets record calls too |
| `TurnStalled` | Interrupt a silent turn, close its session and release the slot. A terminal report already accepted keeps its outcome. |
| `TurnStarted` / `TurnEnded` | Track whether a turn is in progress. Starts increment `Ticket.turns`; [Worker limits](../../writing-a-playbook.md#worker-limits) apply before another turn, retry or recovery. `TurnEnded` stores the worker's last text, and closes the session if the Ticket ended during the turn |
| `InputConsumed` | Marks one Input consumed (`TurnEnded` with `consumeDelivered: true` marks all delivered ones, for runtimes that can't report it) |
| `MessageSent` | Marks a ledger entry `sent`, with the Source's message id. The dispatcher submits it after `Source.send` succeeds |
| `EffectFailed` / `EffectRecovered` | Record a failed effect in `effectFailures` (a newer failure of the same effect replaces the older one), or mark it resolved |
| `ThreadFollowed` / `ThreadUnfollowed` | `{ ticket, thread }`: update the [context Subscription](worker.md#protocol-tools) on both the Thread and Ticket. Reply: `{ type: 'subscription', ok: true }` or `{ type: 'subscription', ok: false, reason }` |
| `HandedBack` | `{ ticket, trigger, reason }`: applies the [handback rules](worker.md#protocol-tools), updating the Trigger's disposition record. The reply is `{ type: 'handback', ok: true, result }` (where it went, in words) or `{ type: 'handback', ok: false, reason }` |
| `WorkerAcked` | `{ ticket, trigger, text }`: checks the [ack rules](worker.md#protocol-tools), then queues the acknowledgement with `ackOf: trigger`. The reply is `{ type: 'ack', ok: true, alreadySent? }` or `{ type: 'ack', ok: false, reason }` |
| `WorkerReported` | Validates the transition and evidence; on success stores the Report and evidence, changes the stage, posts the message per the communication policy (skipping channels that already got the same text), and ends the Ticket on a terminal stage or a `dropped` report. The reply is `{ ok: true, stage, status, alreadySent? }` or `{ ok: false, reason, allowedStages?, missingEvidence? }` |

## `activityOf(ticket): Activity | null`

What an open Ticket is doing (`null` once it has ended). The first matching rule wins:

| Activity | When |
|---|---|
| `needs_person/blocked` | The last Assignment ended with `limit_exceeded`, even if another Input arrived |
| `needs_person/blocked` | An unresolved `effectFailures` entry and no person has written since it failed. This comes first: the person may never have received the question or result |
| `needs_person/answer` | The latest report has a `question` and no person has written since |
| `needs_person/review` | The latest report is `ready` and no person has written since (a message the worker handed back doesn't count as writing) |
| `needs_person/blocked` | The latest report is `blocked` or `failed` and no person has written since |
| `idle` | The pending Assignment waits for the next Input (after a restart) |
| `queued` | No running Assignment |
| `idle` | Running, between turns |
| `working` | Otherwise |

`needs_person/approval` is part of the type but not produced until approvals exist.

The framework cuts every message to people to the playbook's `maxWords`. It counts words with `Intl.Segmenter`, so Chinese and Japanese text is counted by word, not by character.
