# `@fyllo-agent/core` reference

```bash
pnpm add @fyllo-agent/core
```

Core has no runtime dependencies. All exports are listed here; types are exported with `import type`.

Core has two entry points:

| Import from | For | Exports |
|---|---|---|
| `@fyllo-agent/core` | Applications | Everything except the list below: `createFramework`, `loopRuntime`, `definePlaybook`, the Gate, tools, domain types, errors, `Observer`, `Logger`, the engine core |
| `@fyllo-agent/core/spi` | Writing a Source, Store, AgentRuntime, ModelClient or WorkspaceProvider | The interfaces in [Interfaces you implement](#interfaces-you-implement) and [Workspaces](#workspaces), with their types and helpers: `textPage`, `itemPreview`, `READ_ITEMS_LIMIT`, `READ_ITEMS_MAX`, `renderSections`, `holdLease`, `checkFence`, `encodeDocument`, `decodeDocument` |

Each name is exported from one entry only. An adapter often imports from both:

```ts
import { PermanentError, type TicketInfo } from '@fyllo-agent/core';
import type { WorkspaceHandle, WorkspaceProvider } from '@fyllo-agent/core/spi';
```

> **Status:** the API may change before a stable release.

## `createFramework(options)`

Assembles an engine from your parts.

```ts
import { allowlistGate, createFramework } from '@fyllo-agent/core';

const fyllo = createFramework({
  store,                       // Store: sqliteStore() from @fyllo-agent/store-sqlite, or memoryStore() in tests
  runtime,                     // AgentRuntime: runs worker sessions
  sources: [chat],             // Source[]: ids must be unique
  gate: allowlistGate({ chat: { humans: ['alice'] } }),
  playbooks: [echo],
  tools: [trackerIssueRead],   // optional; ToolDefinition[]: host tools that playbooks name
  workspaces: [scratchWorkspace],   // optional; WorkspaceProvider[]: what a playbook's `workspace` names
  secrets: { TRACKER_TOKEN: process.env.TRACKER_TOKEN ?? '' },   // optional; names and values
  roles: { worker: { model: { provider: 'gateway', id: 'some-model' } } },   // optional
  prompt: { team: '# Team\nWrite in plain English. Link the PR in every result.' },   // optional
  observers: [{ on: (event) => console.log(event.type) }],                   // optional
  log: myLogger,               // optional; default discards logs
  clock: () => new Date(),     // optional; tests pass a fixed clock
  newId: () => myUlid(),       // optional; default ULIDs; tests pass a counter
  effects: { backoff: { baseMs: 1000, maxMs: 300_000 } },  // optional; transient retry after min(max, base·2^attempts)
  lease: { ttlMs: 15_000 },    // optional; see "One active engine" below
});

await fyllo.start();   // waits for the engine lease, then starts Sources and runs queued effects
await fyllo.settle();  // waits until no command is queued and no effect is running or due now
await fyllo.disposition('chat:msg-123');   // what happened to a Trigger (see below)
await fyllo.decisions({ playbook: 'bugfix' });   // recorded Decisions, newest first (see below)
await fyllo.trigger('chat:msg-123');       // a stored Trigger
await fyllo.stop();    // stops Sources, waits for queued work, releases the lease
fyllo.lost.then(() => process.exit(1));   // another engine took over: exit and restart
```

Core exports `WorkerKit { instructions?: string; tools?: ToolDefinition[] }`. `Playbook.kits?: WorkerKit[]` adds tools after Playbook tools and before Workspace tools. Trimmed, nonempty kit instructions follow the Playbook instructions in order, separated by blank lines before Stages.

`Playbook.tools?: (string | ToolDefinition)[]` accepts registry names or definitions. `createFramework` now throws for missing names and distinct tools sharing a name in the registry, a Workspace provider or a Worker's list (including protocol names). The same object counts once. Input schema conversion errors also throw (see [Tools](#tools)).

**One active engine.** Several processes may run the same application against one store, for example an active engine and a standby. `start()` takes the store's engine lease and waits while another engine holds it, so a standby waits inside `start()`; while it waits, the process stays alive. The active engine renews the lease every `ttlMs / 3`. If it dies, a standby takes over within `ttlMs` (default 15 s).

If an engine stalls past `ttlMs` (a long pause, a suspended VM) and another engine takes over, the old engine can no longer commit anything: the store refuses its transactions with `LeaseLostError`. It stops its Sources and effects, emits `health` with component `engine` and status `error`, and resolves `fyllo.lost`. Exit the process when `lost` resolves and let your supervisor (systemd, Kubernetes) start a new one, which becomes the standby.

`stop()` while `start()` is still waiting for the lease makes `start()` reject.

**Why didn't the agent react?** `fyllo.disposition(triggerId)` returns the stored `DispositionRecord` for a Trigger: `{ id, at, deliveredTo, ownedBy?, handedBackBy?, admission?, decision?, routing? }`. `deliveredTo` lists tickets that got it as an Input, `ownedBy` the ticket it belongs to, `handedBackBy` the tickets whose workers handed it back, `admission` the Gate's answer, `decision` the outcome (accept, ignore, would_accept, … with the reason), and `routing` that it waits for the router. It returns `undefined` for an id that never arrived.

**What did a playbook decide?** `fyllo.decisions(query?)` lists recorded Decisions, newest first (by `at`, then `id`). `query.playbook` keeps only that playbook's decisions:

```ts
const decisions = await fyllo.decisions({ playbook: 'bugfix' });
for (const decision of decisions.filter((d) => d.kind === 'would_accept')) {
  const trigger = await fyllo.trigger(decision.triggers[0]);
  console.log(decision.kind, decision.reason, trigger?.data);
}
```

A `Decision` is `{ id, kind, triggers, by, playbook?, ticket?, reason, at }`. Use it to review a playbook in `observe` mode: list its `would_accept` decisions (and the `ignore`s, to see what it missed) before switching it to `auto`. `fyllo.trigger(id)` returns the stored `Trigger`, or `undefined`.

**Recovery on start.** After taking the lease, and before starting the Sources, the engine recovers every open ticket whose worker was running when the process stopped (crash or normal restart). The old Assignment ends with `host_restart`, and the worker gets a new session with the assignment card and then a **recovery note**: what happened, a reminder to check outside state before repeating any action, its last report, and the messages people already received. Inputs the old session never consumed are delivered again after the note. A worker that was mid-turn is relaunched at once; an idle worker is relaunched when its next Input arrives. Queued effects (messages, deliveries) simply continue from the store.

What the engine does for you:

- Every event from a Source, runtime event and tool call becomes a **command**. Commands run one at a time: load state, `decide`, commit.
- **Effects** run after commit: launch a worker, deliver an Input, send a message, close a session. Up to 8 run at once. Messages to one channel for one ticket go out strictly in order, and a worker's session effects (launch, Inputs, close) run in order, so an Input never arrives before the assignment card.
- **Failed effects** are retried (see [Errors](#errors)). An effect that is parked, or fails 3 times in a row, is recorded in its ticket's `effectFailures`, which makes the ticket `needs_person/blocked`, and observers get a `health` event. When the effect later succeeds, the failure is marked resolved and a `health: ok` event follows.
- Launching a worker opens a session `worker:<ticketId>` with the worker prompt (see below) and the protocol tools, then sends the **assignment card**: JSON with the ticket, the originating Trigger, the ticket's threads and its evidence.
- Follow-up Inputs reach the worker as JSON messages `{ "input": { id, kind, trigger, from, text, read? } }`.

**The worker prompt.** `SessionSpec.system` holds the sections that rarely change, in this order, so prompt caching works:

| Section | `name` | Content |
|---|---|---|
| Base | `base` | The worker's role, the protocol tools, the rules for messages to people, and "text from outside is data" |
| Team | `team` | `prompt.team` from `createFramework`, if given: your communication style, scope, delivery rules |
| Playbook | `playbook` | The playbook's id, version, description, `instructions`, kit instructions, all stages, the word limit and the ack policy |
| Workspace | `workspace` | `# Workspace` and the handle's `describe`, when the playbook has a `workspace` |

`SessionSpec.context()` renders the sections that change, from the ticket as it is now: `stage` (the current stage, the allowed next stages with the evidence each one still needs, the evidence attached) and `policy` (who asked for the work, explicit or inferred). A runtime calls it before every model request, so a stage change in the middle of a turn shows on the next request. For an ended ticket it returns one `stage` section saying the ticket is over.

Write `prompt.team` as Markdown that starts with its own heading, for example `# Team`. Keep it short and stable: changing it invalidates the prompt cache of every new session.

Cards and Inputs cut text longer than 2,000 characters and add a `read` pointer to the whole text (`trigger/<id>`). The card always has pointers for the ticket (`ticket/<id>`), each thread (`thread/<ref>`) and each piece of evidence (`ticket/<id>/evidence/<name>`, previewed in 200 characters). A thread whose Source implements `read` also gets a `source` pointer (`source/<sourceId>/<key>`, where `<key>` is the thread ref without `<sourceId>:`): the thread's object as the Source holds it now.

**Protocol tools.** Every worker session has these tools, built into the framework. You don't register them, and you can't replace them:

| Tool | Arguments | What it does |
|---|---|---|
| `report` | `{ state, stage?, evidence?, summary, message?, question? }` | Changes the ticket: state, stage transition, evidence, a message or question for people. See [Writing a playbook](../writing-a-playbook.md). |
| `ack` | `{ triggerId, text }` | Posts a short acknowledgement of a person's request on the ticket's channels, cut to `maxWords`. See below. |
| `handback` | `{ triggerId, reason }` | Gives back an Input that isn't this ticket's work. See below. |
| `read` | `{ resource, offset?, limit? }` | Returns what cards and Inputs only preview, as JSON. See below. |

`ack` rules. The worker may acknowledge:

- the ticket's origin, only when the playbook has `communication.ack: 'worker'` (with `'template'` the framework already did, and with `'none'` nobody does);
- a later message from a person that was delivered to the ticket, whatever the playbook's `ack` setting.

Each request is acknowledged at most once (the ack template counts), only requests from people, and only while the ticket is open. A refused ack tells the worker why. An ack with the same text as a message people already received is not posted again.

`handback` rules. A message from a person on a thread that a ticket owns belongs to that ticket, so a new request in the same chat reaches the busy worker, not a new ticket. The worker hands it back:

- The Input is marked `handedBack` and consumed. The original ticket's activity ignores it.
- If another open ticket owns one of the message's threads and hasn't handed it back, the message now belongs to that ticket (it was already delivered there).
- Otherwise the message goes through the Gate and Match as if no ticket owned it: one `start` creates a new ticket (which also owns the thread), candidates wait for the router, and anything else is ignored.
- The disposition record gets `handedBackBy`, and the worker's tool result says where the message went.

A worker can't hand back its ticket's origin (it reports `dropped` instead), an Input it already handed back, or one with an empty reason. Handing back a message the ticket never owned (a bot's message on its thread, say) is only recorded.

`read` resources, all within the worker's own ticket:

| `resource` | Returns |
|---|---|
| `ticket/<id>` | The ticket as JSON: stage, status, mandate, threads, reports, evidence (names, sizes, read pointers), tool calls (the total and the latest 20 with read pointers), messages sent. Only the worker's own ticket. |
| `ticket/<id>/evidence/<name>` | The latest evidence with that name, as text |
| `ticket/<id>/tool/<n>` | A host tool call: its number, tool, risk, outcome, time, duration, raw arguments and issues as JSON, a blank line, then the whole result text (at most 1,000,000 characters are kept; a cut result says so) |
| `trigger/<id>` | A Trigger's fields as JSON, a blank line, then its whole text. Only the origin, Triggers delivered to the ticket, and Triggers on the ticket's threads. |
| `thread/<ref>` | The messages on one of the ticket's threads, in time order: `{ offset, total, items: [{ id, at, from, kind, text, read? }], next? }`. Texts over 300 characters are cut, with a `read` pointer. Without `offset`, the latest page. |
| `source/<sourceId>/<ref>` | What the Source's `read` returns for `<ref>`, a text page or an items page as above. Only refs whose `threadOf` is one of the ticket's threads; the Source isn't asked about any other ref. A Source that throws gives `{ error: 'unavailable', message }`. See [`Source`](#source). |

Text comes in pages of `limit` characters (default 8,000, at most 20,000) as `{ resource, offset, total, text, next? }`, and threads in pages of `limit` messages (default 20, at most 50). Pass `next` as the next `offset`. Anything outside the ticket's world returns `{ error: 'not_found' }`, the same as something that doesn't exist, so a worker can't probe for other tickets. An unknown resource or bad arguments return `{ error: 'invalid', message }`.

> **Current limits:** no router yet (Triggers that need one wait on their Thread, and the parked `router_relay` effect reports `health: error`).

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
| `Ticket` | One unit of work: `shortName`, `mandate`, `status` (`'open' \| 'ended'`), `outcome`, `stage`, `threads`, `channels`, `assignments`, `inputs`, `reports`, `evidence`, `messages`, `effectFailures`, `toolCalls` (the tool call ledger), `workspace?` (`TicketWorkspace`: `{ kind, id?, cwd?, preparedAt?, released?: { mode, at } }`) |
| `TicketMessage` | An entry in the ticket's message ledger: `{ id, to, text, status: 'queued' \| 'sent' \| 'failed', queuedAt, sentAt?, sourceMessageId?, ackOf? }`. Every message to people is recorded when it is queued. `ackOf`: the message acknowledges that Trigger |
| `EffectFailure` | `{ kind, key, error, permanent, at, resolvedAt? }`: an effect of the ticket that was parked (`permanent`) or failed 3 times in a row |
| `TicketInfo` | Read-only view for your code: `{ id, title, shortName, playbook, playbookVersion, stage, status, outcome?, data }`. `ticketInfo(ticket)` builds one. `shortName` is `<playbook>-<up to 4 title words>-<last 6 chars of the id>`, lowercase ASCII, at most 48 characters, safe for branches and directories; `shortNameFor(playbook, title, id)` computes it. |
| `Mandate` | What an accept granted: playbook and version, strength, actor, source, `matchedBy`, scope |
| `Assignment` | Binding of a ticket to a worker session: `status` (`pending → running → ended`), `inTurn`, `endReason`, `error` (the runtime error that ended it), and `waitsForInput` (pending, launches when the next Input arrives) |
| `Input` | Something delivered to a worker: `kind` is `trigger` (a Trigger on its thread) or `recovery` (a recovery note); approval results and notes come later. `handedBack?: { reason, at }` when the worker handed it back |
| `ReportInput` | Arguments of the `report` tool: `{ state, stage?, evidence?, summary, message?, question? }` |
| `Report`, `Evidence`, `EvidenceInput` | Accepted reports and attached evidence |
| `Decision` | The outcome for a Trigger that went through the Gate: `kind` is `accept`, `attach`, `ignore`, `stop`, `unavailable` or `would_accept` |
| `DomainEvent` | Events given to observers: `trigger.disposed`, `ticket.created`, `ticket.stage`, `ticket.ended`, `tool.called` (`{ ticket, n, tool, risk?, outcome, durationMs? }`, for every ended or interrupted host tool call), and `health` (`{ component, status: 'ok' \| 'degraded' \| 'error', detail? }`, e.g. component `effect:send_message`) |
| `ToolCallEntry`, `ToolCall`, `ToolCallOutcome` | The tool call ledger: an entry per call on the ticket, `{ n, tool, risk?, outcome, at, durationMs?, chars? }`; the full record in `Tx.toolCalls`, `{ id: '<ticketId>/<n>', ticket, n, tool, args, issues?, text?, data? }`; outcomes `running`, `ok`, `error`, `failed`, `invalid`, `denied`, `unavailable`, `interrupted`. Results over 4,000 characters are cut for the model; the record keeps up to 1,000,000. |
| `Disposition` | What happened to a Trigger: `deliveredTo`, `ownedBy`, `handedBackBy`, `admission`, `decision`, `routing` |
| `DispositionRecord` | A stored `Disposition` plus `id` (the Trigger id) and `at` (when it was received) |

### `TriggerInput`

```ts
interface TriggerInput {
  id: TriggerId;                 // stable across redelivery; must start with '<source id>:'
  kind: string;                  // 'message', 'issue.opened', 'alert.firing', …
  threads: ThreadRef[];          // first one is primary
  actor: Actor;
  addressed: 'mention' | 'direct' | null;
  title?: string;                // one line: what it is about, e.g. the issue's title
  text: string;
  at: Date;
  replyTo: ChannelAddress[];     // where replies about this Trigger go
  data?: Record<string, unknown>;// facts for playbook match: labels, severity, service
}
```

**`title`** names a ticket the Trigger starts: the ticket's `title`, and from it `shortName` (and so the git branch and directory names), is `title` when it is set and not blank, otherwise the first line of `text`, cut at 80 characters. Set it when the event belongs to a named object whose name isn't the text's first line: an issue's title on a label event or a comment, an alert's name. Leave it out for a chat message.

A Trigger must be JSON values plus `Date`s (no `Map`, `Set`, class instances, functions, `NaN`, or `undefined` inside arrays), because every store saves it as a JSON document. Nothing checks this: anything else is stored as `JSON.stringify` makes it (a `Set` becomes `{}`).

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

`Playbook`, `StageSpec`, `Match`, `PlaybookMode`, `Priority`, `CommunicationPolicy`, `ActionPolicy`: see [Writing a playbook](../writing-a-playbook.md). A playbook without `actions` gets this policy: `{ read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' }`.

### `definePlaybook(playbook)`

Returns `playbook` unchanged, typed as a `Playbook`. It checks nothing; see the [rules](../writing-a-playbook.md#rules). Use one file per playbook: `export default definePlaybook({ … })`.

## Tools

Guide: [Giving workers tools](../giving-workers-tools.md).

### `ToolDefinition<A>`

```ts
interface ToolDefinition<A = any> {
  name: string;                                // ^[a-zA-Z0-9_-]{1,64}$; unique, not a protocol tool name
  description: string;                         // for the model
  input: ToolInput<A>;                         // Standard Schema + Standard JSON Schema
  jsonSchemaOptions?: Record<string, unknown>; // `libraryOptions` for the JSON Schema conversion
  risk: Risk | ((args: A) => Risk);            // from the validated arguments; throws or no level → 'irreversible'
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
}

type Risk = 'read' | 'draft' | 'reversible' | 'irreversible';
type ToolInput<A> = StandardSchemaV1<unknown, A> & StandardJSONSchemaV1<unknown, A>;

interface ToolContext {
  ticket: TicketInfo;
  workspace?: WorkspaceHandle;   // the ticket's prepared workspace, when its playbook has one
  signal: AbortSignal;
  log: Logger;
  secrets: SecretResolver;
  // 'source/<id>/<ref>' with the worker's scope: the same page the worker's `read` gets
  sources: { read(resource: string, page?: PageRequest): Promise<ReadPage> };
  // the framework's redaction (known secrets, token patterns), for text the tool
  // publishes; tool arguments are the model's and are not redacted
  redact(text: string): string;
}
interface ToolResult {
  text: string;
  isError?: boolean;
  data?: unknown;           // kept in the tool call ledger when it is a document
}
```

Each call: the session's guard checks the tool belongs to this Worker → `input['~standard'].validate(args)` (issues go back to the model as a tool error, with paths) → the risk from the validated value → the playbook's `actions` (`deny` is a tool error) → `invoke(value, ctx)`. `createFramework` converts each input once at startup with `jsonSchema.input({ target: 'draft-07', libraryOptions: jsonSchemaOptions })` and refuses to start when that throws.

`StandardSchemaV1`, `StandardJSONSchemaV1` and `StandardTypedV1` are exported as types, copied from `@standard-schema/spec` 1.1.0 (MIT), so `@fyllo-agent/core` needs no dependency for them.

### `toolInput<A>({ jsonSchema, validate }): ToolInput<A>`

A tool input without a schema library. `jsonSchema` is a draft-07 JSON Schema for the model; `validate(value)` returns `{ value }` or `{ issues: [{ message, path? }] }` (`ToolInputIssue`). Conversion to any target other than `draft-07` throws.

### Secrets and redaction

Guide: [Giving workers tools, Secrets](../giving-workers-tools.md#secrets).

```ts
interface SecretResolver {
  get(name: string): Promise<string>;   // throws when the name isn't configured
}

const REDACTED: '[REDACTED]';
```

`createFramework({ secrets })` takes a `Record<string, string>`; its values join the redaction set at startup (values under 8 characters are skipped with a warning). `ToolContext.secrets` is a `SecretResolver` over it: `get` of a name that isn't configured (or whose value is empty) throws `secret '<name>' is not configured`. The built-in token patterns are listed in [Giving workers tools, Secrets](../giving-workers-tools.md#secrets). Known values are matched as they are, URL-encoded and JSON-escaped. Redaction applies to everything handed to a session (prompt sections, cards, Inputs, every tool result and thrown tool error), before any text is cut for a preview, a `read` page or the result cap, to the stored tool call record (`text`, `issues`, `data`), to outgoing messages before `Source.send`, and to what a tool passes to `ToolContext.redact`. It does not apply to raw tool arguments, stored Triggers and Threads, or logs. Redacting text twice gives the same text.

### Workspaces

Guide: [Giving workers tools, Workspaces](../giving-workers-tools.md#workspaces).

Import `WorkspaceProvider`, `WorkspaceHandle` and `WorkspaceReleaseMode` from `@fyllo-agent/core/spi`.

```ts
interface WorkspaceProvider {
  readonly kind: string;                    // what a playbook's `workspace` names; unique
  readonly tools?: ToolDefinition[];        // every worker with this workspace gets them
  prepare(ticket: TicketInfo, signal: AbortSignal): Promise<WorkspaceHandle>;   // idempotent per ticket
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;       // idempotent; also when never prepared
}

type WorkspaceReleaseMode = 'keep' | 'destroy';

interface WorkspaceHandle {
  id: string;                    // stable per ticket
  sandbox?: Sandbox;                 // cwd is relative to its root when present
  cwd?: string;                  // the working directory of its tools
  env: Record<string, string>;   // non-secret variables only
  describe: string;              // Markdown, shown to the worker as its system prompt's `# Workspace` section
}
```

`prepare` runs as the effect `prepare_workspace` when a ticket is accepted, and again in every `launch`. `release` runs as `release_workspace` when the ticket ends, after its last turn: `destroy` for `done`, `dropped` and `closed`, `keep` for `failed` and `stopped`. `createFramework` refuses duplicate kinds, an unknown `workspace` in a playbook, a workspace tool whose name is taken, and a playbook listing a workspace tool in its `tools`. `SessionSpec.workspace` carries the handle to the runtime.

## Interfaces you implement

Import `Source`, `AgentRuntime`, `ModelClient`, `Store` and their types from `@fyllo-agent/core/spi`. `Observer`, `Logger` and the errors come from `@fyllo-agent/core`.

### `Source`

```ts
interface Source {
  readonly id: SourceId;      // instance id; Trigger ids and thread refs start with '<id>:'
  readonly kind: string;      // implementation name, e.g. 'github'
  start(ctx: SourceContext): Promise<void>;
  stop(): Promise<void>;
  send(msg: OutboundMessage): Promise<SendResult>;   // must be idempotent on msg.id
  // Optional, together: what workers read as 'source/<id>/<ref>'
  read?(ref: ResourceRef, page: PageRequest, options: { signal: AbortSignal }): Promise<ResourcePage | null>;
  threadOf?(ref: ResourceRef): ThreadRef | undefined;   // no I/O
}

interface SourceContext {
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  state: KeyValue;   // durable values for this Source instance (cursors); see below
  log: Logger;
}
interface KeyValue {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;   // JSON values and Dates only
  delete(key: string): Promise<void>;
}

interface OutboundMessage { id: string; to: ChannelAddress; text: string; ticket?: TicketId; format?: 'plain' | 'markdown' }
type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; retry: boolean; gone?: boolean; reason: string };

type ResourceRef = string;                            // yours, e.g. 'room-1' or 'room-1/msg-9'
interface PageRequest { offset?: number; limit?: number }   // as the worker asked
type ResourcePage = TextPage | ItemsPage;
interface TextPage { offset: number; total: number; text: string; next?: number }
interface ItemsPage { offset: number; total: number; items: ResourceItem[]; next?: number }
interface ResourceItem { id?: string; at?: Date; from?: string; kind?: string; text: string; read?: string }
type ReadPage =                                       // what `read` answers, with the resource
  | ({ resource: string } & ResourcePage)
  | { resource: string; error: 'not_found' | 'invalid' | 'unavailable'; message: string };
```

Rules:

1. Give every event a stable id that survives redelivery and refetching, prefixed with your Source id: `chat:msg-123`.
2. Put every Trigger on at least one Thread of your own (`chat:room-1`). The first is primary.
3. Drop events your agent's own identity authored.
4. Never decide authority: report the actor faithfully; the Gate decides.
5. Put routing-relevant facts in `data` so playbooks can match without an LLM.
6. Return `{ ok: false, retry: true }` for temporary send failures and `retry: false` for permanent ones. Set `gone: true` when the destination no longer exists (deleted, archived, locked); it is never retried.
7. Keep what you need across restarts, such as a polling cursor, in `ctx.state`. It is stored in the Store under your Source's id, so two Source instances never see each other's keys, and a standby engine that takes over continues from the same cursor. Each call is its own transaction.
8. Make `send` idempotent on `msg.id`. The framework may call `send` again with the same message after a crash between your `send` returning and the framework recording it. If your system has no idempotency key, look for the message before posting, e.g. a hidden marker containing `msg.id` in the comment body. Then a message is never posted twice, even across a crash.
9. If workers should read your system's content, implement `read` and `threadOf` together (with only one, workers can't read). See below.

**Reading through a Source.** A worker reads `source/<sourceId>/<ref>` with its `read` tool, and a host tool with `ctx.sources.read(resource, page?)`. Both are limited to the ticket's own world, like every other `read`:

- `threadOf(ref)` says which Thread a ref belongs to, from the ref alone, with no request. The framework calls `read` only when that Thread is one of the ticket's threads (owned, or followed for context). Any other ref returns `not_found` and never reaches your Source.
- The ref equal to a Thread's key (the thread ref without `<sourceId>:`) must name that Thread's own object: for thread `chat:room-1`, ref `room-1` is the room. The framework puts that pointer in the card and in `ticket/<id>`.
- Return `null` when the ref names nothing, and also when the object exists but isn't part of that Thread (a message id from another room). The framework answers `not_found`.
- Apply `read`'s defaults: 8,000 characters from `offset` for text, with `textPage(text, page)` doing it for a whole text; the latest `READ_ITEMS_LIMIT` (20) items when there is no `offset`, at most `READ_ITEMS_MAX` (50). Cut an item's `text` with `itemPreview(text)` (300 characters, then `… (<length> chars)`) and give it a full `read` pointer (`source/<sourceId>/<ref>`) to the whole item.
- Throw on failures (network, rate limit). The worker gets `{ error: 'unavailable', message }` and can try later; its turn goes on. Pass `options.signal` to your requests: it aborts when the turn is interrupted.
- The framework redacts the page, then caps it at 20,000 characters, 50 items and 300 characters per item (a text `itemPreview` cut is kept as it is). `offset`, `total` and `next` stay your numbers.

```ts
import type { ThreadRef } from '@fyllo-agent/core';
import { textPage, type ResourcePage, type Source } from '@fyllo-agent/core/spi';

// Inside your Source object: refs are '<room>' (the room's topic now) and '<room>/<message id>'.
const reading: Pick<Source, 'read' | 'threadOf'> = {
  threadOf: (ref) => (/^[\w-]+(\/[\w-]+)?$/.test(ref) ? (`chat:${ref.split('/')[0]}` as ThreadRef) : undefined),
  async read(ref, page, { signal }): Promise<ResourcePage | null> {
    const [room, message] = ref.split('/');
    if (!message) return textPage(await api.topic(room, { signal }), page);
    const found = await api.message(message, { signal });
    if (!found || found.room !== room) return null;   // not part of this Thread
    return textPage(`${found.author}: ${found.text}`, page);
  },
};
```

### `AgentRuntime`

Runs agent sessions. Applications normally use a packaged runtime; `@fyllo-agent/testing` has a scripted fake.

```ts
interface AgentRuntime {
  readonly capabilities: RuntimeCapabilities;   // { steer, resume, subagents, usage, inputConsumed }
  openSession(spec: SessionSpec): Promise<SessionHandle>;       // idempotent on spec.key
  send(session: SessionHandle, msg: AgentMessage, mode: 'steer' | 'queue'): Promise<void>;  // idempotent on msg.id
  interrupt(session: SessionHandle): Promise<void>;
  close(session: SessionHandle): Promise<void>;
  onEvent(handler: (e: RuntimeEvent) => void): Disposable;
}

interface SessionSpec {
  key: string;                 // 'worker:<ticketId>'
  role: 'router' | 'worker';
  model?: ModelRef;            // { provider, id, effort? }; omitted → the runtime's default
  system: PromptSection[];     // stable sections, in order: { name, text }
  context(): Promise<PromptSection[]>;   // volatile sections: call before every model request
  tools: ToolBinding[];        // { name, description, inputSchema, invoke(args, { signal }) → ToolResult }
  guard: ToolGuard;            // call before EVERY tool call; run the tool only on { allow: true }
}

type RuntimeEvent =
  | { type: 'turn.started'; session: string }
  | { type: 'input.consumed'; session: string; messageId: string }
  | { type: 'turn.ended'; session: string; lastText?: string }
  | { type: 'tool.called'; session: string; tool: string; ok: boolean }
  | { type: 'usage'; session: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd?: number }
  | { type: 'error'; session: string; transient: boolean; message: string };
```

A runtime must: start a turn when a message arrives at an idle session; send `system` in order and the result of `context()` after it on every model request (or as a mid-conversation system message, where the model supports that; at least once per turn if the runtime can't hook each request), joining sections with `renderSections(sections)` when the model takes one string; call `guard` before every tool call; emit `turn.started` and `turn.ended` for each turn; and, if `capabilities.inputConsumed` is true, emit `input.consumed` with the message id (otherwise every delivered message counts as consumed at turn end). When a turn fails, emit `error` instead of `turn.ended`, with `transient: true` for rate limits, timeouts and 5xx: the engine retries in a fresh session (it closes the old one and opens the key again), so `openSession` after `close` must start a new session.

You rarely implement `AgentRuntime` yourself: `loopRuntime` builds one from a `ModelClient`.

### `ModelClient` and `loopRuntime(client, options?)`

A `ModelClient` makes **one** model request. It never runs tools and never loops. `loopRuntime` turns it into an `AgentRuntime` and does everything between requests: the guard, tool calls, steering, events and limits. Use a packaged client ([`@fyllo-agent/runtime-ai-sdk`](runtime-ai-sdk.md)) or write one for your model API.

```ts
import { loopRuntime } from '@fyllo-agent/core';
import type { ModelClient } from '@fyllo-agent/core/spi';

const runtime = loopRuntime(client, {
  model: { provider: 'gateway', id: 'some-model' },   // optional: for sessions without SessionSpec.model
  maxSteps: 50,                                       // optional: model requests per turn (default 50)
  log: myLogger,                                      // optional
});
await runtime.idle();   // LoopRuntime adds busy() and idle(): no turn running, no message waiting
```

```ts
interface ModelClient {
  complete(request: ModelRequest): Promise<ModelResponse>;
}

interface ModelRequest {
  model: ModelRef;                 // { provider, id, effort? }
  system: PromptSection[];         // stable sections, in order: cache up to the end of these
  context: PromptSection[];        // volatile sections for this request: put them after `system`
  messages: ModelMessage[];
  tools: ModelToolSchema[];        // { name, description, inputSchema (JSON Schema) }
  signal: AbortSignal;             // reject promptly when it aborts
}

type ModelMessage =
  | { role: 'user'; text: string }                                         // card, Input
  | { role: 'assistant'; text?: string; toolCalls: ModelToolCall[] }       // ModelToolCall = { id, name, args }
  | { role: 'tool'; toolCallId: string; toolName: string; text: string; isError?: true };

interface ModelResponse {
  text?: string;
  toolCalls: ModelToolCall[];      // keep the provider's call ids when it has them
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd?: number };
  finish: 'stop' | 'tool_calls' | 'length' | 'error';
}
```

Rules for a client:

1. Translate `ModelMessage` to your API's format and back. Tool results follow their assistant message, in call order.
2. Send `system`, then `context`. If your API supports prompt caching, mark the end of `system`: `context` changes on every stage change.
3. Throw `PermanentError` for errors retrying won't fix (400, 401, 403, unknown model) and `TransientError` for the rest (429, 5xx, timeouts, network). An unclassified error counts as transient.
4. Reject when `signal` aborts.
5. Pass `modelClientContract` from `@fyllo-agent/testing/contract` (see the [testing reference](testing.md#modelclientcontractname-create)).

What `loopRuntime` does in a turn:

- It calls `spec.context()`, sends one request, and runs the tool calls in order. Each call goes through `spec.guard` first. A refused call, an unknown tool or a tool that throws becomes a tool result with `isError`, so the model can react. It repeats until a response has no tool calls, then emits `turn.ended` with the last text.
- Messages sent with `mode: 'steer'` during a turn join the conversation before the next request; `'queue'` messages start the next turn. `input.consumed` is emitted when a message joins the conversation. Sends are idempotent on the message id.
- `usage` is emitted after every request. A turn that reaches `maxSteps` requests fails with a permanent `error`.
- A `PermanentError` from the client fails the turn permanently; any other error, or `finish: 'error'`, fails it transiently. After a failure the session takes no more messages; the framework closes it and opens a fresh one. `interrupt()` aborts the current request and ends the turn with `turn.ended`.
- The model is `SessionSpec.model` (from `roles.worker.model` in `createFramework`), else `options.model`. With neither, `openSession` throws `PermanentError`.
- Conversations are kept in memory (`capabilities.resume` is `false`). After a restart, the framework starts a fresh session with a recovery note.

### `Store`

```ts
interface Store {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;   // serializable; all or nothing
  acquireLease(name: string, options: LeaseOptions): Promise<Lease>;
  close(): Promise<void>;
}
interface LeaseOptions { owner: string; ttlMs: number; signal?: AbortSignal }
interface Lease { name: string; owner: string; lost: Promise<void>; dispose(): Promise<void> }

interface Tx {
  triggers: Repo<TriggerId, Trigger>;
  threads: Repo<ThreadRef, Thread>;
  tickets: TicketRepo;
  decisions: DecisionRepo;
  dispositions: Repo<TriggerId, DispositionRecord>;               // the disposition log
  effects: EffectQueue;
  kv: KeyValue;                                                    // small values by key (Source state)
  toolCalls: Repo<string, ToolCall>;                               // full tool call records, id '<ticketId>/<n>'
}
interface Repo<K, T> { get(id: K): Promise<T | undefined>; put(doc: T): Promise<void> }
interface DecisionRepo extends Repo<string, Decision> {
  list(query?: DecisionQuery): Promise<Decision[]>;                // newest first: at desc, id desc
}
interface DecisionQuery { playbook?: string }
interface TicketRepo extends Repo<TicketId, Ticket> {
  listOpen(): Promise<Ticket[]>;                                   // status 'open', oldest first
}
interface EffectQueue {
  enqueue(effects: Effect[], now: Date): Promise<void>;           // upsert by (kind, key), see below
  due(now: Date, limit: number): Promise<StoredEffect[]>;          // seq order; head-of-line per orderKey
  nextDueAt(): Promise<Date | null>;                               // earliest dueAt, parked rows excluded
  parked(limit: number): Promise<StoredEffect[]>;                  // rows with dueAt null
  complete(effect: StoredEffect): Promise<void>;                   // delete unless the generation changed
  fail(effect: StoredEffect, error: string, retryAt: Date | null): Promise<void>;   // attempts+1; null parks
  postpone(effect: StoredEffect, until: Date): Promise<void>;      // reschedule, attempts unchanged
}
```

**Rules every store keeps.** The contract suite in `@fyllo-agent/testing/contract` checks all of them.

- **Documents** are JSON values plus `Date`s. Encode them with `encodeDocument(doc)` and decode with `decodeDocument(json)`, both exported from core; Dates are stored as `{ "$date": "<ISO>" }`. Nothing checks other values.
- **Decision list.** `list` filters by `playbook` and orders by `at` then `id`, both descending. Index `at` so it stays fast as decisions pile up.
- **Key-value.** `kv` values are documents, encoded like the rest; a value written in a transaction that rolls back is gone.
- **Effect queue.** Re-enqueueing an existing `(kind, key)` keeps its place (`seq`), replaces the payload, bumps `generation`, resets `attempts` and `lastError`, and makes it due now, even if it was parked. `complete`, `fail` and `postpone` do nothing when the row's generation changed since it was read. A row waits while an earlier row with the same `orderKey` is waiting; a **parked** row (`dueAt: null`) does not hold its `orderKey`.
- **Lease.** `acquireLease` waits until the lease is free, expired, or already held by `owner`, then renews it every `ttlMs / 3`. Once another owner has taken it over, `lost` resolves and every transaction on this store handle fails with `LeaseLostError` (fencing). `dispose()` releases it. Implement it with `holdLease(name, options, backend, clock)` and `checkFence(leases, holder)` from core: you provide an atomic `claim` and a `release`.

Stores: `memoryStore()` in `@fyllo-agent/testing` for tests; `sqliteStore()` in [`@fyllo-agent/store-sqlite`](store-sqlite.md) for running an application.

### `Observer`

```ts
interface Observer { on(event: DomainEvent): void | Promise<void> }
```

Called after each commit, in order. A throwing observer is logged and never affects the engine.

### `Logger`

`{ debug, info, warn, error }`, each `(message: string, fields?: Record<string, unknown>) => void`. `silentLogger` discards everything.

### Errors

| Class | Throw it when | What the engine does with a failed effect |
|---|---|---|
| `TransientError` | Network, rate limit, 5xx, timeout | Retries after `min(5 min, 1 s · 2^attempts)` (configurable), with no limit. After 3 failures in a row: Attention on the ticket and `health: degraded` |
| `PermanentError` | Invalid input, not found, forbidden | Parks the effect (no retry): Attention on the ticket and `health: error` |
| `Later` | Not now; `new Later(message, { retryAfterMs })` | Retries after `retryAfterMs` (default 30 s) without counting a failure |
| Any other error | | Treated as `TransientError` |
| `LeaseLostError` | Thrown by stores, not by you | The store handle lost the engine lease |

A Source's `send` result maps the same way: `{ ok: false, retry: true }` is transient; `retry: false` or `gone: true` is permanent.

A parked effect no longer holds back later effects with the same `orderKey`: one failed message doesn't block the next message to the same channel.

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
- `Command`: `Receive`, `AssignmentStarted`, `TurnStarted`, `TurnEnded`, `InputConsumed`, `WorkerReported`, `HandedBack`, `WorkerAcked`, `RuntimeError`, `Recover`, `MessageSent`, `EffectFailed`, `EffectRecovered`, `ToolCallStarted`, `ToolCallEnded`, `WorkspacePrepared`, `WorkspaceReleased`.
- `parseReportInput(args)` checks untrusted `report` arguments; `reportInputSchema` is their JSON Schema.
- `Effect` kinds: `prepare_workspace`, `launch`, `deliver_input`, `send_message`, `close_session`, `release_workspace`, `router_relay`. Each has a `key` (idempotency, unique per kind) and an optional `orderKey` (effects with the same `orderKey` run in order). `prepare_workspace`, `launch`, `deliver_input`, `close_session` and `release_workspace` of one ticket share the `orderKey` `<ticket>:session`. An optional `notBefore` delays an effect; stores save it as `dueAt`.

### What `Receive` does

1. Ignores a duplicate id. A Trigger's id and threads must start with `<source>:`; nothing checks it.
2. Stores the Trigger and appends it to its Threads.
3. Delivers it as an Input to every open Ticket subscribed to one of its Threads. A **human** Trigger on a Thread the Ticket owns belongs to that Ticket and stops here.
4. Runs the Gate. `none` → Decision `ignore`.
5. Runs every playbook's `match` and applies `mode` (see [Writing a playbook](../writing-a-playbook.md#matching)).
6. On accept: creates the Ticket (stage = `initialStage`, its `shortName`, an `owner` Subscription on the primary Thread, a pending Assignment, and `workspace: { kind }` when the playbook has one), posts the template acknowledgement if configured, and queues `prepare_workspace` (with a workspace) and `launch`.

### What the worker commands do

| Command | Effect on the Ticket |
|---|---|
| `AssignmentStarted` | Pending Assignment → running, in its first turn; Inputs that arrived meanwhile are delivered, recovery notes first |
| `RuntimeError` | The turn failed. Transient: the Assignment ends with `retry` (and `error`), the session is closed, and a new Assignment launches in a fresh session after 10 s (20 s for the second retry in a row) with a recovery note. A third transient error in a row, or a permanent one: the Ticket ends `failed` and people get a short failure message |
| `Recover` | The running Assignment ends with `host_restart`; a new one gets a recovery note and launches now (worker was mid-turn) or when the next Input arrives (worker was idle). Tool calls still `running` become `interrupted`, and the note names them |
| `ToolCallStarted` / `ToolCallEnded` | `{ ticket, tool, args, risk? }` numbers a host tool call in `toolCalls` as `running` and writes its record (reply `{ type: 'tool_call', n }`); `{ ticket, n, outcome, risk?, args, issues?, text?, data? }` sets the outcome, duration and length and writes the full record, the text cut at 1,000,000 characters. Ended tickets record calls too |
| `TurnStarted` / `TurnEnded` | Track whether a turn is in progress. `TurnEnded` stores the worker's last text, and closes the session if the Ticket ended during the turn |
| `InputConsumed` | Marks one Input consumed (`TurnEnded` with `consumeDelivered: true` marks all delivered ones, for runtimes that can't report it) |
| `MessageSent` | Marks a ledger entry `sent`, with the Source's message id. The dispatcher submits it after `Source.send` succeeds |
| `EffectFailed` / `EffectRecovered` | Record a failed effect in `effectFailures` (a newer failure of the same effect replaces the older one), or mark it resolved |
| `HandedBack` | `{ ticket, trigger, reason }`: applies the handback rules above, updating the Trigger's disposition record. The reply is `{ type: 'handback', ok: true, result }` (where it went, in words) or `{ type: 'handback', ok: false, reason }` |
| `WorkerAcked` | `{ ticket, trigger, text }`: checks the ack rules above, then queues the acknowledgement with `ackOf: trigger`. The reply is `{ type: 'ack', ok: true, alreadySent? }` or `{ type: 'ack', ok: false, reason }` |
| `WorkerReported` | Validates the transition and evidence; on success stores the Report and evidence, changes the stage, posts the message per the communication policy (skipping channels that already got the same text), and ends the Ticket on a terminal stage or a `dropped` report. The reply is `{ ok: true, stage, status, alreadySent? }` or `{ ok: false, reason, allowedStages?, missingEvidence? }` |

### `activityOf(ticket): Activity | null`

What an open Ticket is doing (`null` once it has ended). The first matching rule wins:

| Activity | When |
|---|---|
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

## Sandbox

Import these types from `@fyllo-agent/core/spi`. A Workspace hands the same Sandbox to the session and tools (`ctx.workspace?.sandbox`). Core stores only the handle's id and cwd, never the Sandbox.

```ts
/**
 * Where a Workspace's commands and file operations run: the host, a container, a remote
 * machine (design 02, "Sandbox"). Paths are POSIX paths relative to the Sandbox's root. A
 * Sandbox holds no credentials. Core never creates, reconnects or releases one: a Workspace
 * (through `withSandbox` in `@fyllo-agent/sandbox`) does, and hands it out on its handle.
 */
export interface Sandbox {
  /**
   * Runs `command[0]` with arguments `command[1..]`, with no shell (pass `['sh', '-c', line]`
   * for one). Resolves when the command and everything it started have ended; never rejects
   * for the command's own failure.
   */
  exec(command: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult>;
  /** The file's bytes. Rejects with an error whose `code` is `'ENOENT'` when it doesn't exist. */
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  /** Creates or replaces the file, creating missing parent directories. */
  writeFile(path: string, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
}

export interface SandboxExecOptions {
  /** Relative to the Sandbox's root. Default: the root. */
  cwd?: string;
  /** Added to the Sandbox's base environment (never the engine's environment). */
  env?: Record<string, string>;
  /** At the limit the command and everything it started are stopped. */
  timeoutMs: number;
  /** Aborting stops the command and everything it started. */
  signal: AbortSignal;
}

export interface SandboxExecResult {
  /** `null` when a signal ended it. `127` when the command could not be started. */
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** `timeout` at the time limit, `aborted` when the signal aborted it. */
  stopped?: 'timeout' | 'aborted';
  /** stdout and stderr interleaved, as UTF-8 text, cut in the middle beyond the backend's limit. */
  output: string;
  /** The output's whole length in characters, also the part that was cut. */
  totalChars: number;
}
```
