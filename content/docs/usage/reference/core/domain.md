# Domain types

[Core reference](../core.md) · `@fyllo-agent/core`

`ActorKind` classifies an Actor. `TicketStatus` and `TicketOutcome` describe the lifecycle; `AssignmentStatus` and `AssignmentEndReason` describe a session. `InputKind`, `ReportState` and `EvidenceKind` describe what workers receive and report.

## Records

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
| `Ticket` | One unit of work: `shortName`, `mandate`, `routerNote?`, `turns?` (Worker turns started), `status` (`'open' \| 'ended'`), `outcome`, `stage`, `threads`, `channels`, `assignments`, `inputs`, `reports`, `evidence`, `messages`, `effectFailures`, `toolCalls` (the tool call ledger), `workspace?` (`TicketWorkspace`: `{ kind, id?, cwd?, preparedAt?, released?: { mode, at } }`) |
| `TicketMessage` | An entry in the ticket's message ledger: `{ id, to, text, status: 'queued' \| 'sent' \| 'failed', queuedAt, sentAt?, sourceMessageId?, ackOf? }`. Every message to people is recorded when it is queued. `ackOf`: the message acknowledges that Trigger |
| `EffectFailure` | `{ kind, key, error, permanent, at, resolvedAt? }`: an effect of the ticket that was parked (`permanent`) or failed 3 times in a row |
| `TicketInfo` | Read-only view for your code: `{ id, title, shortName, playbook, playbookVersion, stage, status, outcome?, data }`. `ticketInfo(ticket)` builds one. `shortName` is `<playbook>-<up to 4 title words>-<last 6 chars of the id>`, lowercase ASCII, at most 48 characters, safe for branches and directories; `shortNameFor(playbook, title, id)` computes it. |
| `Mandate` | What an accept granted: playbook and version, strength, actor, source, `matchedBy`, scope |
| `Assignment` | Binding of a ticket to a worker session: `status` (`pending → running → ended`), `inTurn`, `endReason`, `limit?` (`maxTurns` or `stallMs`), `error` (the runtime error that ended it), `resumeInput?: string` (id of the Input in a resumed Ticket's assignment card), `recovery?: string` (the note in the assignment card after restart or retry), and `waitsForInput` (pending, launches when the next Input arrives) |
| `Input` | Something delivered to a worker: `kind` is `trigger` (a Trigger on its thread); approval results and notes come later. `handedBack?: { reason, at }` when the worker handed it back |
| `ReportInput` | Arguments of the `report` tool: `{ state, stage?, evidence?, summary, message?, question? }` |
| `Report`, `Evidence`, `EvidenceInput` | Accepted reports and attached evidence |
| `Decision` | The current engine records `accept`, `ignore`, `would_accept` or `unavailable`. `DecisionKind` also reserves `attach` and `stop`. A Trigger awaiting routing has no Decision |
| `DomainEvent` | Events given to observers: `trigger.disposed`, `ticket.created`, `ticket.stage`, `ticket.ended`, `ticket.resumed`, `tool.called` (`{ ticket, n, tool, risk?, outcome, durationMs? }`, for every ended or interrupted host tool call), and `health` (`{ component, status: 'ok' \| 'degraded' \| 'error', detail? }`, e.g. component `effect:send_message`) |
| `ToolCallEntry`, `ToolCall`, `ToolCallOutcome` | The tool call ledger: an entry per call on the ticket, `{ n, tool, risk?, outcome, at, durationMs?, chars? }`; the full record in `Tx.toolCalls`, `{ id: '<ticketId>/<n>', ticket, n, tool, args, issues?, text?, data? }`; outcomes `running`, `ok`, `error`, `failed`, `invalid`, `denied`, `unavailable`, `interrupted`. For results over 4,000 characters the model sees the first and last 2,000; the record keeps up to 1,000,000 in order. |
| `Disposition` | What happened to a Trigger: `deliveredTo`, `ownedBy`, `handedBackBy`, `admission`, `decision`, `routing` |
| `DispositionRecord` | A stored `Disposition` plus `id` (the Trigger id) and `at` (when it was received) |

### `TriggerInput`

```ts
interface TriggerInput {
  id: TriggerId;                 // stable across redelivery; must start with '<source id>:'
  kind: string;                  // 'message', 'issue.opened', 'alert.firing', …
  threads: ThreadRef[];          // first one is primary
  links?: ThreadRef[];         // related Threads, not delivery targets
  actor: Actor;
  addressed: 'mention' | 'direct' | null;
  title?: string;                // one line: what it is about, e.g. the issue's title
  text: string;
  at: Date;
  replyTo: ChannelAddress[];     // where replies about this Trigger go
  data?: Record<string, unknown>;// facts for playbook match: labels, severity, service
}
```

A nonblank Router title takes precedence. Otherwise **`title`** names a ticket the Trigger starts: the ticket's `title`, and from it `shortName` (and so the git branch and directory names), is `title` when it is set and not blank, otherwise the first line of `text`. Secrets are redacted before the 80-character cut; the stored Trigger stays intact. Set it when the event belongs to a named object whose name isn't the text's first line: an issue's title on a label event or a comment, an alert's name. Leave it out for a chat message.

A Trigger must be JSON values plus `Date`s (no `Map`, `Set`, class instances, functions, `NaN`, or `undefined` inside arrays), because every store saves it as a JSON document. Nothing checks this: anything else is stored as `JSON.stringify` makes it (a `Set` becomes `{}`).
