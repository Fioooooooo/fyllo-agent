# `@fyllo-agent/core` reference

```bash
pnpm add @fyllo-agent/core
```

Core has no runtime dependencies. All exports are listed here; types are exported with `import type`.

> **Status (M0):** in-memory walking skeleton. The API will change until the bug-fix and incident scenarios run on it.

## Domain types

| Type | What it is |
|---|---|
| `SourceId` | Instance id of a Source, chosen by you: `'github-main'`, `'cli'` |
| `ThreadRef` | `` `${SourceId}:${string}` ``, e.g. `'github-main:org/repo#123'` |
| `TriggerId` | `` `${SourceId}:${string}` ``, unique within its Source |
| `TicketId` | String (ULID) |
| `Actor` | `{ id: string; kind: 'human' \| 'bot' \| 'system'; name?: string }`: who caused a Trigger, as the Source knows them |
| `ChannelAddress` | `{ source: SourceId; target: string; replyTo?: string }`: where a message goes |
| `TriggerInput` | What a Source hands to `ctx.receive` (see below) |
| `Trigger` | A stored `TriggerInput` plus `source` and `receivedAt` |
| `Thread` | `{ id, triggers, subscriptions, batch }` |
| `Subscription` | `{ ticket, kind: 'owner' \| 'context' }` |
| `Ticket` | One unit of work: `mandate`, `status` (`'open' \| 'ended'`), `outcome`, `stage`, `threads`, `channels`, `assignments`, `inputs`, `reports`, `evidence` |
| `TicketInfo` | Read-only view for your code: `{ id, title, playbook, playbookVersion, stage, status, outcome?, data }`. `ticketInfo(ticket)` builds one. |
| `Mandate` | What an accept granted: playbook and version, strength, actor, source, `matchedBy`, scope |
| `Assignment` | Binding of a ticket to a worker session: `status` (`pending → running → ended`), `inTurn` |
| `Input` | Something delivered to a worker (a Trigger on its thread, later approval results and notes) |
| `ReportInput` | Arguments of the `report` tool: `{ state, stage?, evidence?, summary, message?, question? }` |
| `Report`, `Evidence`, `EvidenceInput` | Accepted reports and attached evidence |
| `Decision` | The outcome for a Trigger that went through the Gate: `kind` is `accept`, `attach`, `ignore`, `stop`, `unavailable` or `would_accept` |
| `DomainEvent` | Events given to observers: `trigger.disposed`, `ticket.created`, `ticket.stage`, `ticket.ended` |
| `Disposition` | What happened to a Trigger: `deliveredTo`, `ownedBy`, `admission`, `decision`, `routing` |

### `TriggerInput`

```ts
interface TriggerInput {
  id: TriggerId;                 // stable across redelivery; must start with '<source id>:'
  kind: string;                  // 'message', 'issue.opened', 'alert.firing', …
  threads: ThreadRef[];          // first one is primary
  actor: Actor;
  addressed: 'mention' | 'direct' | null;
  text: string;
  at: Date;
  replyTo: ChannelAddress[];     // where replies about this Trigger go
  data?: Record<string, unknown>;// facts for playbook match: labels, severity, service
}
```

## Gate

```ts
interface Gate {
  admit(trigger: Trigger, ctx: GateContext): Admission;   // pure and synchronous
}
interface GateContext { threadHasLiveTicket: boolean }
type Admission =
  | { strength: 'explicit'; reason: string }
  | { strength: 'inferred'; reason: string }
  | { strength: 'none'; reason: string };
```

### `allowlistGate(config)`

```ts
import { allowlistGate } from '@fyllo-agent/core';

const gate = allowlistGate({
  'github-main': { humans: ['alice', 'bob'], bots: ['dependabot[bot]'] },
  'alerts-prod': { systems: 'inferred' },
  'chat':        { humans: ['ou_123'], requireMention: true },
});
```

| Actor | Result |
|---|---|
| Listed human who addressed the agent | `explicit` |
| Listed human who didn't | `inferred`, or `none` with `requireMention: true` |
| Listed bot | `inferred` |
| System actor, with `systems: 'inferred'` | `inferred` (systems are never `explicit`) |
| Anyone else, or a Source with no entry | `none` |

## Playbooks

`Playbook`, `StageSpec`, `Match`, `PlaybookMode`, `Priority`, `CommunicationPolicy`: see [Writing a playbook](../writing-a-playbook.md).

### `validatePlaybooks(playbooks): string[]`

Returns one message per problem (empty when valid). `createFramework` runs it and refuses to start on errors; call it yourself in a unit test to catch mistakes early.

## Engine core (advanced)

You don't call these to build an application: `createFramework` runs them. They are exported for store adapters, replay tools and tests.

```ts
import { decide, type State, type Command, type Env } from '@fyllo-agent/core';

const transition = decide(state, command, env);
// transition.changes  → whole documents to upsert (triggers, threads, tickets, decisions)
// transition.effects  → side effects to run after commit
// transition.events   → DomainEvents for observers
// transition.reply    → the answer for the caller (e.g. receive: 'accepted' | 'duplicate')
```

- `decide` is pure: no I/O, and the same `state`, `command` and `env` always give the same transition. It never mutates `state`.
- `State` is `{ config: { gate, playbooks }, triggers, threads, tickets }`, a snapshot holding what the command needs. A record missing from a map is treated as not existing.
- `Env` is `{ now: Date; newId(): string }`.
- `Command` (M0): `Receive`, `AssignmentStarted`, `TurnStarted`, `TurnEnded`, `InputConsumed`, `WorkerReported`.
- `Effect` kinds (M0): `launch`, `deliver_input`, `send_message`, `close_session`, `router_relay`. Each has a `key` (idempotency, unique per kind) and an optional `orderKey` (effects with the same `orderKey` run in order).

### What `Receive` does

1. Rejects a Trigger whose id or threads don't start with `<source>:`, and ignores a duplicate id.
2. Stores the Trigger and appends it to its Threads.
3. Delivers it as an Input to every open Ticket subscribed to one of its Threads. A **human** Trigger on a Thread the Ticket owns belongs to that Ticket and stops here.
4. Runs the Gate. `none` → Decision `ignore`.
5. Runs every playbook's `match` and applies `mode` (see [Writing a playbook](../writing-a-playbook.md#matching)).
6. On accept: creates the Ticket (stage = `initialStage`, an `owner` Subscription on the primary Thread, a pending Assignment), posts the template acknowledgement if configured, and queues `launch`.

### What the worker commands do

| Command | Effect on the Ticket |
|---|---|
| `AssignmentStarted` | Pending Assignment → running, in its first turn; Inputs that arrived meanwhile are delivered |
| `TurnStarted` / `TurnEnded` | Track whether a turn is in progress. `TurnEnded` stores the worker's last text, and closes the session if the Ticket ended during the turn |
| `InputConsumed` | Marks one Input consumed (`TurnEnded` with `consumeDelivered: true` marks all delivered ones, for runtimes that can't report it) |
| `WorkerReported` | Validates the transition and evidence; on success stores the Report and evidence, changes the stage, posts the message per the communication policy, and ends the Ticket on a terminal stage or a `dropped` report. The reply is `{ ok: true, stage, status }` or `{ ok: false, reason, allowedStages?, missingEvidence? }` |

### `activityOf(ticket): Activity | null`

What an open Ticket is doing (`null` once it has ended). The first matching rule wins:

| Activity | When |
|---|---|
| `needs_person/answer` | The latest report has a `question` and no person has written since |
| `needs_person/review` | The latest report is `ready` and no person has written since |
| `needs_person/blocked` | The latest report is `blocked` or `failed` and no person has written since |
| `queued` | No running Assignment |
| `idle` | Running, between turns |
| `working` | Otherwise |

`needs_person/approval` is part of the type but not produced until approvals exist.

`truncateWords(text, maxWords)` is the cut the framework applies to every message to people. It counts words with `Intl.Segmenter`, so Chinese and Japanese text is counted by word, not by character.
