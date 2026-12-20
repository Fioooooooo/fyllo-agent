# 04 Engine

> Target engine. The [current command and effect lists](../usage/reference/core/engine.md) include single-card routing and FIFO Worker slots, but not priority scheduling, hooks, approvals or pause/resume controls.

This document describes how the framework runs: the event flow, router and worker loops, protocol tools, scheduling, durability, recovery and context. It builds on [01](01-domain-model.md)–[03](03-playbooks.md).

## Structure: functional core, imperative shell

```mermaid
flowchart TB
  subgraph Shell[Imperative shell]
    SRC[Source adapters] --> CMD
    RT[Runtime adapter events] --> CMD
    TOOLS[Tool calls] --> CMD
    TIMER[Timers: deadlines, stalls] --> CMD
    CMD[Command queue] --> APPLY
    APPLY[Apply: load state, run core, commit changes + effects] --> DB[(Store)]
    DB --> DISP[Effect dispatcher]
    DISP --> RT2[Runtime: open session, send, interrupt]
    DISP --> OUT[Sources: send messages]
    DISP --> HOOK[Hooks, approved actions, workspace prepare]
  end
  subgraph Core[Functional core: pure, no I/O]
    DEC["decide(state, command) → { changes, effects, events }"]
  end
  APPLY --> DEC
```

- **Core:** pure functions such as `decide(state, command) → transition`. No I/O, no clock (time is passed in), no randomness (ids are passed in). Every domain rule lives here and is unit-tested without mocks.
- **Shell:** turns the outside world into **commands**, applies transitions in a Store transaction, and runs **effects** after commit.
- Commands are processed **one at a time** in one engine process (a single command queue). Event rates are per minute, not per millisecond, so this is fast enough, and it removes a whole class of races. A Store lease guarantees one active engine. Standby instances wait for the lease.

DeepSeek's `Engine` follows the same pattern (synchronous core, single writer, effects enqueued inside the transaction). Here it is made explicit as pure functions.

### The core's signature

```ts
function decide(state: State, command: Command, env: Env): Transition;

interface Env {
  now: Date;                 // the clock, read once by the shell per command
  newId(): string;           // ULIDs in production; a counter in tests
}

interface State {            // a snapshot loaded by the shell for this command
  config: { gate: Gate; playbooks: ReadonlyMap<string, Playbook> };   // application code, not stored
  triggers: Map<TriggerId, Trigger>;
  threads: Map<ThreadRef, Thread>;
  tickets: Map<TicketId, Ticket>;
}

interface Transition {
  changes: Changes;          // whole documents to upsert: triggers, threads, tickets, decisions
  effects: Effect[];         // enqueued in the same transaction
  events: DomainEvent[];     // given to Observers after commit
  reply?: Reply;             // the answer to a command that came from a tool call, e.g. a refused report
}
```

- Time and ids come in through `env`, not through the command. One command can need several new ids (ticket, assignment, input, message), and the shell can't know how many in advance. `decide` stays deterministic: the same state, command and `env` always give the same transition.
- `state` is a plain snapshot. For each command kind, the shell's loader reads what `decide` needs: for `Receive`, the trigger id (dedup), the trigger's threads and the tickets that subscribe to them; for worker commands, the ticket. A record missing from the snapshot means it does not exist, so the loader and `decide` are tested together.
- `changes` are upserts of whole documents, matching the Store's JSON-document layout ([02](02-spi.md#store)).
- Commands that come from a tool call (`report`, `route`, `ack`, …) can return a `reply`, which the shell returns to the agent as the tool result. A refused report is not an error: it is a reply with the reason and the allowed options.

### Commands

| Command | From |
|---|---|
| `Receive(trigger)` | Source → `ctx.receive` |
| `RouterDelivered`, `RouterDecided`, `RouterFinished` | Router relay, the `route` tool and the end of a Router turn |
| `WorkerReported(report)`, `WorkerAcked`, `HandedBack`, `ThreadFollowed/Unfollowed`, `SpawnRequested` | worker protocol tools |
| `ToolCallGuarded(call)` | the runtime guard (returns allow / deny / pending-approval) |
| `ApprovalDecided(approvalId, decision, actor)` | an approval Trigger or the panel |
| `ActionExecuted(approvalId, result)` | the effect dispatcher |
| `MessageSent(message)`, `EffectFailed(effect, error, permanent)`, `EffectRecovered(effect)` | the effect dispatcher: a message went out; an effect of a ticket failed for good or 3 times in a row; such an effect succeeded after all |
| `Recover(ticket)` | the shell on start, once per open ticket |
| `AssignmentStarted`, `InputConsumed`, `TurnEnded`, `RuntimeError`, `UsageReported` | runtime events |
| `TurnStarted(ticket)` | Worker turn started; counts toward the Ticket's `maxTurns` |
| `TurnStalled(ticket)` | no runtime event for `stallMs` during a Worker turn |
| `Tick(now)` | timer: eval deadlines, stall checks, approval expiry, limits |
| `Stop(ticket, actor)`, `Retry(ticket)`, `Pause()`, `Resume()` | panel / admin API |

## End-to-end flow

1. **Receive.** Deduplicate by trigger id. Store the Trigger, append it to its Threads, record correlation links.
2. **Fan-out.** Add one Input per subscribed open Ticket, regardless of the number of matching Threads. Run the Playbook's [end rule](03-playbooks.md#end-rules) before waking the Worker. A human Trigger belongs to the first open `owner`. A claimed Trigger goes no further. Bot and system Triggers are delivered as context only. They never resume an ended Ticket and are not owned, so they continue to step 3.
3. **Gate.** Unowned Triggers get an Admission. `none` → Decision `ignore`. For an admitted human Trigger, try ended owners in subscription order. Resume only the first eligible Ticket and skip matching for new work if it claims the Trigger.
4. **Match.** Run playbooks ([03](03-playbooks.md#matching)). Correlation is checked first: a matching open ticket with the same key absorbs the Trigger.
5. **Route.** A single `start` creates the ticket (respecting mode). A `candidate` joins the Thread's pending batch. When no routing decision is running on that Thread, the engine queues a `router_relay` effect with a **candidate card**.
6. **Accept.** Creating a ticket happens in one transaction: Ticket + Mandate + Subscriptions (primary thread + correlated threads), an `ack` (if the playbook's `ack` is `template`), `prepare_workspace` and `launch` effects, and the `onAccept` hook.
7. **Launch.** When a slot is free ([Scheduling](#scheduling)): prepare the workspace (again; it is idempotent, [02](02-spi.md#workspace)), open the worker session, send the **assignment card** as the first message.
8. **Work.** Inputs are delivered as they arrive (`steer` if supported). Tool calls go through the guard. Reports update stage, evidence and attention.
9. **Talk.** Messages go through the outbox to the Ticket's channels, in order.
10. **End.** A terminal stage, `endOn`, `dropped`, a stop, or giving up after failure ends the Ticket: `onEnd` hook, release the workspace (destroy for `done`, `dropped`, `closed`; keep for `failed`, `stopped`; never under a running turn, [02](02-spi.md#workspace)), close the session when the current turn ends (immediately if no turn is running; there is no grace period). Subscriptions are retained. Resume eligibility expires 14 days after the Ticket ends.

**Resume.** Check the [Mandate](05-safety.md#authority-layers). Keep the original Ticket, its history, Subscriptions and turn count. Keep a current non-terminal stage; otherwise use the current Playbook's initial stage. Emit `ticket.resumed`, create another Assignment and include the waking Input in its card, not a second turn. Prepare the Workspace and launch a fresh session unless the Ticket has exhausted its turn budget. Do not repeat the acceptance acknowledgement.

## The router

**Current implementation.** One session handles one Trigger at a time. Its only tool is `route` with a single `accept` or `ignore`. The card includes the Trigger preview, recent Thread messages, candidate Playbooks, Tickets on that Thread and any handback. The engine checks the Trigger id and candidate list and enforces the original Admission and Playbook mode. Accept uses the same transaction as a deterministic start.

All relays share the `router` order key. A relay stays in the Store with its delivery attempt and 120 s deadline until the turn finishes. A committed Decision is never repeated; without one, the first timeout starts a new session and sends the card again. A second timeout, a runtime failure or a turn ending without a valid Decision records `unavailable`. The next card waits for the previous turn to finish, not just the tool result.

### Target protocol

**Role:** route only. It reads candidate cards, picks `accept` (with a playbook), `attach` (to an existing ticket), `ignore` or `stop`, and replies to people only when routing itself needs a reply ("I can't help with that", "which repository?").

**Tools:**

| Tool | Arguments | Notes |
|---|---|---|
| `route` | `decisions: [{ kind: 'accept'\|'attach'\|'ignore'\|'stop', triggerId, playbook?, ticketId?, title?, note? (≤30 words), reason }]` (1–20 items) | Each item validated independently. Accept requires a playbook from the card's candidates or the catalog. Attach requires an explicit reference to that ticket. |
| `reply` | `{ triggerId, text }` | ≤ `maxWords`. Only for routing replies. Results come from workers. |
| `read` | `{ resource, offset?, limit? }` | Paged access to triggers, threads, tickets (summaries), playbook catalog |
| `ticket_note` | `{ ticketId, text (≤100 words) }` | Pass a fact from one ticket to another |
| `request_status` | `{ ticketId }` | Ask an idle worker for a report |

The router has **no shell, no file access, no source-write tools**. It reads only through `read`.

**Candidate card** (inline, capped):

```json
{
  "trigger": { "id": "...", "kind": "message", "actor": "alice (explicit)", "text": "…≤2000 chars…", "read": "trigger/<id>" },
  "thread": { "id": "...", "recent": ["…5 messages, 200 chars each…"], "read": "thread/<id>" },
  "candidate_playbooks": [{ "id": "bugfix", "description": "…" }],
  "tickets_on_thread": [{ "id": "...", "title": "...", "status": "ended:done", "stage": "pr_open" }],
  "referenced_tickets": [ … ],
  "handed_back": { "from": "<ticket>", "reason": "…" } | null
}
```

**Batching:** while the router is thinking, new candidates on other threads queue up and are delivered together in the next message. Candidates on the same thread merge into that thread's next batch. Deadline: 120 s from **delivery** (not arrival). After 2 expiries the Decision is `unavailable` and shows as Attention.

**Long life and rotation.** The router session is **rotated**, unlike DeepSeek's single never-rotated session. Rotation happens after N decisions or T tokens (configurable), and at startup when the runtime can't resume. A new router session starts with its normal system prompt plus a **state digest** generated from the Store: open tickets (id, title, playbook, stage, activity) and the last few decisions. All routing state lives in the Store, so rotation is cheap and loses nothing. This replaces relying on compaction.

**Cost note:** most traffic (GitHub labels, alerts) matches deterministically and never reaches the router. The router mainly handles chat requests and handbacks.

## Workers

One session per Ticket (`worker:<ticketId>`), opened on the first launch and reused across Assignments when the runtime can resume.

**Assignment card** (first message):

```json
{
  "ticket": { "id": "...", "title": "...", "playbook": "bugfix", "stage": "triage" },
  "trigger": { "…": "the originating trigger, capped, with read pointer" },
  "recovery": "recovery note after a restart or retry (omitted on first launch)",
  "note": "router note if any (≤30 words)",
  "evidence": [{ "name": "issue_snapshot", "preview": "…", "read": "ticket/<id>/evidence/issue_snapshot" }],
  "parent": { "id": "...", "playbook": "incident", "brief": "…" } | null
}
```

**Protocol tools (built in, always present):**

| Tool | Purpose |
|---|---|
| `report` | State, stage transition, evidence, message to people, question ([03](03-playbooks.md#stages-evidence-and-reports)) |
| `ack` | `{ triggerId, text }`: confirm a request once, naming the object and expected result |
| `read` | `{ resource, offset?, limit? }`: paged resources: triggers, threads, evidence, related tickets, Source `read` |
| `handback` | `{ triggerId, reason }`: a message on my thread that isn't my work → back to Gate/Match/Router |
| `follow_thread` / `unfollow_thread` | `{ thread }`: add or remove a `context` Subscription on a linked Thread. Never change an `owner` Subscription |
| `spawn_ticket` | Start a child ticket under an allowed playbook |

**`ack` rules.** A worker may acknowledge the ticket's origin only when the playbook's `communication.ack` is `worker`, and any later Trigger from a person delivered to the ticket, whatever the setting. At most once per Trigger: the ledger entry records `ackOf`, and the ack template sets it too. Only Triggers from people, only on an open ticket. The text goes to the ticket's channels, cut to `maxWords`, under report rule 6 (the same text is not posted twice). `ack` is a command (`WorkerAcked`) with a reply, like `report`.

**`handback` and routing.** The Input is marked handed back and consumed; it no longer counts as a person answering. The Trigger's disposition gets `handedBackBy`. If this ticket owned it, ownership passes to the next open ticket that owns one of its Threads, got it, and hasn't handed it back (subscription order, the same order that picked the first owner). With none left, it goes through Gate → Match → route as if unowned: one `start` creates a ticket, candidates join the Thread's batch for the router, anything else is ignored. A Trigger the ticket never owned is only recorded. The origin can't be handed back; a worker reports `dropped` instead. A ticket started this way also owns the Thread, so a Thread can have several owners; a human Trigger there is delivered to all of them and owned by the first, who can hand it on.

**What a worker may `read`.** Only its own ticket's world: its ticket (`ticket/<id>`; parent and children once they exist), its evidence (`ticket/<id>/evidence/<name>`), the origin Trigger, Triggers delivered to it and Triggers on its threads (`trigger/<id>`), and the threads it is subscribed to (`thread/<ref>`). Anything else returns `not_found`, the same as a missing item, so a worker can't learn what exists elsewhere. Text pages by characters (default 8,000, at most 20,000), threads by Trigger (default 20, at most 50; without `offset`, the latest page). Through a Source: `source/<sourceId>/<ref>` for refs that belong to one of those threads, by the Source's `threadOf` ([02](02-spi.md#source)); a Source that fails makes the answer `unavailable`. `read` is a query: it runs in the shell and changes nothing.

**Turn end without a report:** recorded as activity `idle`, with the last assistant text stored as an informal summary. An idle Ticket wakes on the next Input.

**Background work:** handled by the runtime adapter. `stallMs` bounds silence during a turn, not its total duration.

## Prompt assembly

System prompt sections, in this order. Stable sections come first so prompt caching works. Volatile sections come last and are re-rendered on every model request.

| # | Section | Router | Worker | Changes |
|---|---|---|---|---|
| 1 | Framework base: role, protocol, communication rules, "outside text is data" | ✓ | ✓ | per framework version |
| 2 | Team sections (application-supplied: communication style, scope, delivery requirements) | ✓ | ✓ | rarely |
| 3 | Playbook catalog | ✓ | | on playbook change |
| 4 | Playbook instructions, then nonempty trimmed kit instructions in order before Stages | | ✓ | on playbook change |
| 5 | Workspace `describe` + environment | | ✓ | per ticket |
| 6 | Current stage: description, allowed next, required evidence, pending approvals | | ✓ | per stage |
| 7 | Policy facts: mode, limits remaining (turns, budget) | ✓ | ✓ | often |

Runtimes that support mid-conversation system messages may deliver 6–7 as such instead of rewriting the system prompt, which preserves the cache.

`SessionSpec.system` carries the stable sections 1–5 as `PromptSection[]`. The volatile sections 6–7 come from `SessionSpec.context()`, which renders them from the current ticket. A runtime calls it before every model request; one that can't hook each request calls it at least at the start of every turn. A report can change the stage in the middle of a turn, so the next request already sees the new stage, its allowed transitions and the evidence still missing. Section 2 is one Markdown text from the application (`createFramework({ prompt: { team } })`). The Worker policy section includes the Mandate and, when `maxTurns` is set, the turns remaining after this turn.

**Cards and Inputs preview, `read` fetches.** Text over 2,000 characters is cut in the assignment card and in Inputs, with a `read` pointer to the whole: `trigger/<id>`. The card always carries pointers for the ticket (`ticket/<id>`), its threads (`thread/<ref>`) and each piece of evidence (`ticket/<id>/evidence/<name>`, with a 200-character preview).

## Scheduling

**Current implementation.** `scheduler.slots` limits Worker concurrency; omission leaves it uncapped. Due launches and idle wakes wait in effect insertion order. Workspace preparation reserves the launch slot. A steer uses the existing slot. Turn end, runtime failure or failed startup frees it. Waiting Workers do not block the Router, outbox or retry timers. Reserved slots and priority ordering below are targets.

- `slots`: the maximum number of concurrently **running** workers (a turn in progress, or launching).
- `reserved.human`: slots usable only to wake a ticket for a human's message. New work can never stop a person from continuing an existing ticket.
- `reserved.urgent`: slots usable only by `urgent` playbooks.
- Queue order: urgent launch/wake > human wake > normal wake > normal launch > low.
- A ticket holds its slot only during a turn (and during workspace preparation). An idle ticket holds none.

## Durability: the effect queue

Every side effect is an **effect row** written in the same transaction as the decision that caused it.

```sql
create table effect (
  kind        text not null,        -- 'router_relay' | 'launch' | 'deliver_input' | 'send_message' | 'run_hook'
                                    -- | 'prepare_workspace' | 'release_workspace' | 'execute_action' | 'source_follow' | 'close_session'
  key         text not null,        -- idempotency key (e.g. message id, '<ticket>:<input>')
  payload     jsonb not null,
  order_key   text,                 -- effects with the same order_key run strictly in sequence (e.g. '<ticket>:<channel>')
  seq         bigint not null,      -- monotonic insertion order
  generation  int not null default 0, -- bumped when the row is re-enqueued (coalescing)
  attempts    int not null default 0,
  due_at      timestamptz,          -- null: parked after a permanent failure
  last_error  text,
  primary key (kind, key)
);
```

Dispatcher rules (from DeepSeek's `effects.ts`):
- Enqueue is an UPSERT: re-enqueueing the same `(kind, key)` coalesces and bumps `generation`.
- On success, the row is deleted only if `generation` is unchanged, so a newer enqueue is never lost.
- `Later` reschedules after its `retryAfterMs` (default 30 s) without counting a failure. `TransientError`, and any error that isn't one of the three classes, backs off with `min(5 min, 1 s·2^attempts)` and retries without a limit. `PermanentError` parks the row (`due_at` null) with its error.
- A parked row **releases its `order_key`**: later effects with the same key still run. One undeliverable message must not silence a ticket on its channel; the failure itself is visible as Attention (below).
- When an effect that belongs to a ticket is parked, or fails 3 times in a row, the dispatcher submits `EffectFailed`. The ticket records the failure and shows `needs_person/blocked` until the effect succeeds (`EffectRecovered`), a person's Input arrives, or the ticket ends. Each such failure also emits a `health` event (`degraded` after 3 transient failures, `error` when parked; `ok` on recovery).
- Per-kind concurrency limits. `order_key` makes effects run head-of-line: messages to one channel for one ticket (`<ticket>:<source>:<target>`), router relays, and a worker session's effects (`<ticket>:session`: `prepare_workspace`, `launch`, `deliver_input`, `close_session` and `release_workspace` share it, so the workspace is ready before the worker starts and an Input never reaches a worker before its assignment card).
- The dispatcher wakes at the next future deadline among order-key heads, when a slot frees up and whenever a commit enqueues effects. A due row waiting for a slot must not hide a later deadline.
- An effect may carry `notBefore` (e.g. a relaunch after backoff); it is stored as its `due_at`.

### The outbox

`send_message` effects are the outbox. Each message has a framework-generated id that stays the same across retries, and Sources are idempotent on it ([02](02-spi.md#source)). The dispatcher can still call `send` twice for one message, after a crash between `send` returning and the row being deleted; the Source's idempotency makes that harmless.

- Every message a ticket queues is recorded in the ticket's **message ledger** (id, channel, text, status `queued`). When `send` succeeds, the dispatcher submits `MessageSent` and the entry becomes `sent`; a parked message becomes `failed`. The ledger feeds the recovery note, the panel and the attention metrics ([Observability](#observability)).
- The engine redacts before the `maxWords` cut and duplicate check. The dispatcher scans again right before `Source.send` ([05](05-safety.md#credentials)); the ledger keeps the text as queued.
- A report's message identical to a `queued` or `sent` ledger entry for the same channel is not posted again ([03](03-playbooks.md#stages-evidence-and-reports), rule 6).

## Recovery

On start, after taking the lease ([02](02-spi.md#store)):

1. Effects resume from the table.
2. Assignments that were `running` end with `host_restart`. The new Assignment stores a **recovery note** (`recovery?: string`). It goes in the assignment card, not a separate Input, so the first model request includes it: "The host restarted during your turn. Check your workspace, git state and the external systems before repeating any outside action." Workers are told about their last report and the messages already sent to people (from the ledger); Inputs the old session never consumed are delivered again, after the card. `pending` Assignments keep their queued `launch` effect. Tool calls still `running` in the ledger become `interrupted`, and the note names them: they may or may not have taken effect, so the worker checks before calling them again.
   - A worker that was **mid-turn** or has unread Inputs relaunches at once. A worker that was **idle** with no unread work (between turns, e.g. waiting for a review) gets a new Assignment that **waits for its next Input** (`waitsForInput`) and launches then, with the note first. Relaunching every idle ticket on each restart would cost a model turn per ticket and could post messages nobody asked for. The ticket's activity stays `idle`.
3. Approved-but-not-executed actions are executed only if the tool has an `idempotencyKey`. Otherwise they become Attention ("approved action may or may not have run; confirm").
4. Evaluations in progress requeue.
5. Sources restart from their stored cursors. Reconcile polls catch missed webhooks.

## Context management

DeepSeek's "Inline & Spill", made a framework rule:

- **Inline with caps:** every card and tool result is capped (trigger text 2000 chars, thread messages 200 each, report summaries 600, tool results 4000).
- **Spill with pointers:** anything cut becomes `{ "preview": "…", "chars": N, "read": "<resource>" }`.
- **Navigable resources:** every id the agent sees can be read: `trigger/<id>`, `thread/<id>?offset=`, `ticket/<id>`, `ticket/<id>/evidence/<name>`, `ticket/<id>/reports`, `ticket/<id>/tool/<n>` (a tool call's full arguments and output), plus Source-specific `source/<id>/<ref>` resolved through `Source.read` (refs of the ticket's threads only; each thread in the card carries its `source` pointer when its Source has `read`). Following ids from one resource to the next is the "chain of recall".
- **Redacted:** everything handed to a session (prompt sections, cards, Inputs, tool results) passes the secret redaction of [05](05-safety.md#credentials); text is redacted before the caps above cut it, so no part of a secret shows at a cut.
- **Router stays small:** it sees summaries, never transcripts unless it explicitly reads `ticket/<id>/transcript`, and it is told not to.

## Health and the watchdog

**Current Worker limits.** `maxTurns` counts `turn.started` events per Ticket, including retries. The last allowed turn may finish the Ticket. If the Ticket is still open when that turn ends, fails or is interrupted by a host restart, it cannot launch again. `stallMs` runs only inside a turn and resets on every runtime event for that session. Either limit ends an active Assignment with `limit_exceeded` and records `Assignment.limit`; the Ticket stays open and blocked. A stall after a terminal report interrupts the remaining turn without changing the outcome. That interrupt bypasses the workspace release waiting for the same turn.

**Target checks:**

| Check | Attention raised when |
|---|---|
| Stall | A ticket is `working` with no runtime event for `stallMs` |
| Loop | The same tool with the same arguments is called 5× in one Assignment, or the same refused report is sent 3× |
| Budget | 80% of `maxCostUsd` / `maxTurns` used (warning). At 100% the turn is interrupted and the ticket reported `blocked: limit` |
| Duration | `maxDurationMs` exceeded |
| Effects | One item failed 3× in a row |
| Sources | 3 consecutive failed polls, or no webhook for an unusual period (per Source) |
| Router | 2 consecutive `unavailable` decisions |

Attention items go to the panel and, optionally, an ops channel.

**Later:** an LLM watchdog as an ordinary playbook. A timer Source emits a `health.review` Trigger every N minutes, and a `watchdog` playbook reads ticket summaries through `read` and reports suspected drift as Attention. No special machinery is needed.

## Pause and stop

- **Pause:** stops launches, deliveries, routing and outgoing messages. Sources keep recording. Running turns finish. Deadlines move by the pause length.
- **Stop (ticket):** interrupts the turn, ends the ticket as `stopped`, withdraws pending approvals, sends nothing further. Only a new accept restarts the work.
- **Kill switch:** `fyllo.pause()` plus interrupting all sessions; available from the panel and the admin API.

## Observability

- **Disposition log:** for every Trigger, what happened to it (filtered, admitted, matched, routed, fanned out to tickets X, ignored because Y). This answers "why didn't the agent react?" It is stored per Trigger in the same transaction as the decision, and read with `fyllo.disposition(triggerId)`.
- **Per-ticket ledger:** stage changes, reports, approvals, tool calls with risk, usage and cost. Every host tool call is recorded with its number on the ticket, tool, risk, raw arguments, the guard's answer, the validation issues or the full result, and its duration. The model gets the capped result; the full one is readable as `ticket/<id>/tool/<n>`.
  - **Where it is kept.** The Ticket holds a short entry per call, `{ n, tool, risk?, outcome, at, durationMs?, chars? }`, numbered from 1 per ticket; it stays small, and the watchdog and a panel read it. The full record `{ id: '<ticketId>/<n>', ticket, n, tool, args, issues?, text?, data? }` is a document in the Store's `toolCalls`, so a ticket's document doesn't grow with tool output. The entry's `outcome` is authoritative.
  - **Through the core.** A host tool call is two commands: `ToolCallStarted` (assigns `n`, writes the raw arguments and the risk, outcome `running`), sent after validation and the action policy, right before the tool runs, so an interrupted call shows its risk; and `ToolCallEnded` (the outcome and the full record). A call that never runs (invalid, denied, refused by the guard, or whose validation threw) is started and ended at once. If the start can't be recorded, the tool doesn't run.
  - **Outcomes:** `ok`; `error` (the result had `isError`); `failed` (the tool or its validation threw); `invalid` (validation issues); `denied` (the action policy); `unavailable` (the guard: the tool isn't offered); `interrupted` (still `running` on host restart or when a Worker limit was reached); `running` while it runs.
  - **Limits.** A result over 4,000 characters reaches the model as its first 4,000 and a line `… (N chars) The whole result: read ticket/<id>/tool/<n>`. The stored text is cut at 1,000,000 characters (`chars` keeps the full length), so one tool can't fill the database. `data` is kept only when it is a document (JSON values and Dates); anything else is left out and logged.
  - **Observers** get a `tool.called` event per ended call: ticket, `n`, tool, risk, outcome, duration.
- **Observers** export the same events to logs, metrics or OpenTelemetry.
- **Attention metrics.** Fyllo is meant to save people's attention, so the ticket ledger and the Observers carry what an application needs to measure it:
  - Messages sent to people per ticket, and per ticket outcome
  - Questions asked per ticket; time until a person answers
  - Human interventions (stop, retry, takeover) per ticket
  - Cost per completed ticket, by playbook
  - Time from Trigger to the first useful result

### Preparing a Workspace again

Acceptance prepares the Workspace and each Assignment launch prepares it again. After a host restart, a Worker mid-turn or with unread work relaunches immediately, otherwise on its next Input. A transient runtime failure relaunches after a delay. A reply delivered to an existing blocked Assignment does not relaunch it or run prepare.
