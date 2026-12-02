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
