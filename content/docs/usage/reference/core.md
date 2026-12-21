# `@fyllo-agent/core` reference

```bash
pnpm add @fyllo-agent/core
```

Core has no runtime dependencies. Use `import type` for types.

Core has two entry points:

| Import from | For | Exports |
|---|---|---|
| `@fyllo-agent/core` | Applications | `createFramework`, `loopRuntime`, `definePlaybook`, the Gate, tools, domain types, errors, `Observer`, `Logger`, the engine core |
| `@fyllo-agent/core/spi` | Writing a Source, Store, AgentRuntime, ModelClient or WorkspaceProvider | Adapter interfaces, with their types and helpers: `textPage`, `itemPreview`, `READ_ITEMS_LIMIT`, `READ_ITEMS_MAX`, `renderSections`, `holdLease`, `checkFence`, `encodeDocument`, `decodeDocument` |

Each name is exported from one entry only. An adapter often imports from both:

```ts
import { PermanentError, type TicketInfo } from '@fyllo-agent/core';
import type { WorkspaceHandle, WorkspaceProvider } from '@fyllo-agent/core/spi';
```

> **Status:** the API may change before a stable release.

## Reference by task

| Topic | Details |
|---|---|
| <a name="domain-types"></a><a name="triggerinput"></a>[Domain types](core/domain.md) | TriggerInput, Ticket, Assignment, Report and Decision |
| <a name="gate"></a><a name="allowlistgateconfig"></a><a name="playbooks"></a><a name="defineplaybookplaybook"></a>[Gate and Playbooks](core/playbooks.md) | Admission, matching, `definePlaybook`, kits and tool registration |
| <a name="tools"></a><a name="tooldefinitiona"></a><a name="toolinputa-jsonschema-validate--toolinputa"></a><a name="secrets-and-redaction"></a>[Tools and secrets](core/tools.md) | `ToolDefinition`, `toolInput`, risk and redaction |
| <a name="workspaces"></a><a name="sandbox"></a>[Workspaces and Sandbox](core/workspace.md) | Provider lifecycle, handles, files and commands |
| <a name="source"></a>[Source](core/source.md) | Intake, cursor state, sends and scoped reads |
| <a name="agentruntime"></a><a name="modelclient-and-loopruntimeclient-options"></a>[AgentRuntime and ModelClient](core/runtime.md) | Sessions, model requests and `loopRuntime` |
| <a name="store"></a>[Store](core/store.md) | Transactions, effects and leases |
| <a name="engine-core-advanced"></a><a name="what-receive-does"></a><a name="what-the-worker-commands-do"></a><a name="activityofticket-activity--null"></a>[Engine core](core/engine.md) | `decide`, commands and `activityOf` |
| [Worker protocol](core/worker.md) | Prompt, assignment card, Inputs and protocol tools |

## `createFramework(options)`

`createFramework(options: FrameworkOptions): Framework` assembles an engine from your parts. This example shows the available options; for a complete application see [Connecting GitHub](../connecting-github.md).

```ts
import { allowlistGate, createFramework } from '@fyllo-agent/core';

const fyllo = createFramework({
  store,                       // Store: sqliteStore() from @fyllo-agent/store-sqlite, or memoryStore() in tests
  runtime,                     // AgentRuntime: runs Router and Worker sessions
  sources: [chat],             // Source[]: ids must be unique
  gate: allowlistGate({ chat: { humans: ['alice'] } }),
  playbooks: [echo],
  tools: [trackerIssueRead],   // optional; ToolDefinition[]: host tools that playbooks name
  workspaces: [scratchWorkspace],   // optional; WorkspaceProvider[]: what a playbook's `workspace` names
  secrets: { TRACKER_TOKEN: process.env.TRACKER_TOKEN ?? '' },   // optional; names and values
  roles: {                     // optional; each role defaults to the runtime's model
    worker: { model: { provider: 'gateway', id: 'some-model' } },
    router: { model: { provider: 'gateway', id: 'routing-model' } },
  },
  scheduler: { slots: 4 },      // optional; no Worker cap by default
  prompt: { team: '# Team\nWrite in plain English. Link the PR in every result.' },   // optional
  observers: [{ on: (event) => console.log(event.type) }],                   // optional
  log: myLogger,               // optional; default discards logs
  clock: () => new Date(),     // optional; tests pass a fixed clock
  newId: () => myUlid(),       // optional; default ULIDs; tests pass a counter
  effects: { backoff: { baseMs: 1000, maxMs: 300_000 } },  // optional; transient retry after min(max, base·2^attempts)
  lease: { ttlMs: 15_000 },    // optional; see "One active engine" below
});

void fyllo.lost.then(() => process.exit(1));   // another engine took over: exit and restart
await fyllo.start();   // waits for the engine lease, then starts Sources and runs queued effects
await fyllo.settle();  // drains commands and runnable effects; does not wait for turns or slots
await fyllo.disposition('chat:msg-123');   // what happened to a Trigger (see below)
await fyllo.decisions({ playbook: 'bugfix' });   // recorded Decisions, newest first (see below)
await fyllo.trigger('chat:msg-123');       // a stored Trigger
await fyllo.stop();    // stops Sources, waits for queued work, releases the lease
```

**Worker concurrency.** `scheduler.slots` counts Workers preparing a Workspace, launching or in a turn. Idle Workers hold no slot. Launches and idle wakes wait in insertion order among due effects; `priority` does not change their order. A follow-up to a running Worker uses its slot. Routing and outgoing messages do not need Worker slots.

**One active engine.** Several processes may run the same application against one store, for example an active engine and a standby. `start()` takes the store's engine lease and waits while another engine holds it, so a standby waits inside `start()`; while it waits, the process stays alive. The active engine renews the lease every `ttlMs / 3`. After a crash, the standby can claim the lease when it expires (default TTL 15 s).

If an engine stalls past `ttlMs` (a long pause, a suspended VM) and another engine takes over, the old engine can no longer commit anything: the store refuses its transactions with `LeaseLostError`. It stops its Sources and effects, emits `health` with component `engine` and status `error`, and resolves `fyllo.lost`. Exit the process when `lost` resolves and let your supervisor (systemd, Kubernetes) start a new one, which becomes the standby.

`stop()` while `start()` is still waiting for the lease makes `start()` reject.

### Diagnosing a Trigger

`fyllo.disposition(triggerId)` returns the stored `DispositionRecord` for a Trigger: `{ id, at, deliveredTo, ownedBy?, handedBackBy?, admission?, decision?, routing? }`. `deliveredTo` lists tickets that got it as an Input, `ownedBy` the ticket it belongs to, `handedBackBy` the tickets whose workers handed it back, `admission` the Gate's answer, `decision` the outcome (accept, ignore, would_accept, … with the reason), and `routing` that it waits for the router. It returns `undefined` for an id that never arrived.

### Reviewing decisions

`fyllo.decisions(query?)` lists recorded Decisions, newest first (by `at`, then `id`). `query.playbook` keeps only that playbook's decisions:

```ts
const decisions = await fyllo.decisions({ playbook: 'bugfix' });
for (const decision of decisions.filter((d) => d.kind === 'would_accept')) {
  const trigger = await fyllo.trigger(decision.triggers[0]!);
  console.log(decision.kind, decision.reason, trigger?.data);
}
```

A `Decision` is `{ id, kind, triggers, by, playbook?, ticket?, reason, at }`. Use it to review a playbook in `observe` mode: list its `would_accept` decisions before switching it to `auto`. Current `ignore` decisions have no `playbook`, so use `fyllo.decisions()` without a filter to inspect them. `fyllo.trigger(id)` returns the stored `Trigger`, or `undefined`.

### Recovery on start

A Ticket that exhausted its [Worker limits](../writing-a-playbook.md#worker-limits) stays blocked. Otherwise, after taking the lease and before starting the Sources, the engine recovers every open ticket whose worker was running when the process stopped (crash or normal restart). The old Assignment ends with `host_restart`, and the worker gets a new session with a **recovery note** in the first assignment card (`recovery`): what happened, a reminder to check outside state before repeating any action, its last report, and the messages people already received. Inputs the old session never consumed are delivered again after the card. On a resumed Ticket, Inputs before the most recent resume stay in history and are not replayed. A worker that was mid-turn or has unread Inputs relaunches at once; otherwise it waits for the next Input. Queued effects (messages, deliveries) simply continue from the store.

What the engine does for you:

- Every incoming Trigger, lifecycle event and recorded host tool call becomes a **command**. Commands run one at a time: load state, `decide`, commit.
- **Effects** run after commit: launch a worker, deliver an Input, send a message, close a session. Up to 8 run at once. Messages to one channel for one ticket go out strictly in order, and a worker's session effects (launch, Inputs, close) run in order, so an Input never arrives before the assignment card.
- **Transient effect failures** are retried (see [Errors](#errors)). An effect that is parked, or fails 3 times in a row, is recorded in its ticket's `effectFailures`, which makes the ticket `needs_person/blocked`, and observers get a `health` event. When the effect later succeeds, the failure is marked resolved and a `health: ok` event follows.
- Launching a worker opens a session `worker:<ticketId>` with the [worker prompt](core/worker.md) and the protocol tools, then sends the **assignment card**: JSON with the ticket, the originating Trigger, the ticket's threads and its evidence.
- Follow-up Inputs reach the worker as JSON messages `{ "input": { id, kind, trigger, from, text, read? } }`.

## Interfaces you implement

Import `Source`, `AgentRuntime`, `ModelClient`, `Store` and their types from `@fyllo-agent/core/spi`. `Observer`, `Logger` and the errors come from `@fyllo-agent/core`.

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
