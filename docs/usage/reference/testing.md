# `@fyllo-agent/testing` reference

```bash
pnpm add -D @fyllo-agent/testing
```

Test helpers for Fyllo applications: run your Sources, playbooks and Gate end to end without tokens. See [Testing your application](../testing.md) for a full walkthrough.

## `createHarness(options): Promise<Harness>`

```ts
const h = await createHarness({
  playbooks: [myPlaybook],          // required
  scripts: [[turn1, turn2]],        // optional: worker scripts in session-open order
  capabilities: { steer: false },   // optional: fake runtime capabilities
  allow: { humans: ['me'] },        // optional: CLI allowlist (default: 'me' is allowed)
  gate: myGate,                     // optional: replaces the allowlist entirely
  start: new Date('2026-01-01'),    // optional: manual clock start
});
```

| `Harness` member | |
|---|---|
| `say(text, overrides?)` | Type a CLI line and wait until everything it caused has finished. Returns `'accepted'` or `'duplicate'`. |
| `settle()` | Wait until the engine and the fake runtime are both quiet. |
| `advance(ms)` | Move the manual clock forward. |
| `framework`, `store`, `runtime`, `cli` | The parts, for assertions. |
| `events` | Every `DomainEvent`, in order. |
| `stop()` | Stop the engine. |

## `fakeRuntime(options?): FakeRuntime`

An `AgentRuntime` that plays scripted turns.

```ts
const runtime = fakeRuntime({
  scripts: [[turnA1, turnA2], [turnB1]],   // session-open order; arrays are copied per session
  capabilities: { inputConsumed: false },  // default: steer and inputConsumed on
});
```

- A message to an idle session starts a turn. Messages that arrive during a turn are played together in the next turn. `send` is idempotent on the message id.
- A turn is `Step[]` or `(view: TurnView) => Step[] | Promise<Step[]>`, with `TurnView = { messages, spec, history }`.
- `Step` is `{ tool: string; args: unknown }` (guarded, then invoked through the session's tool binding), `{ text: string }` (the last text becomes the turn's `lastText`), or `{ error: string; transient?: boolean }`: the turn fails with a runtime `error` event (transient unless `transient: false`), no `turn.ended` follows, and later steps don't run.
- Emits `turn.started`, `input.consumed` (when the capability is on), `tool.called` and `turn.ended`.

| `FakeRuntime` member | |
|---|---|
| `sessions` / `session(key)` | `FakeSession { key, spec, turns: TurnRecord[], closed }` |
| `TurnRecord` | `{ messages, calls: ToolCallRecord[], lastText?, unscripted?, error?, failed? }` (`failed`: a scripted `error` step ended it); `ToolCallRecord = { tool, args, allowed, result }` |
| `script(turns, key?)` | Append turns to an open session's script, or queue a script for a later session |
| `busy()` / `settle()` | Is a turn running or waiting? Wait until not. |
| `unscripted()` | Session keys of turns that found no script left |
| `scriptErrors()` | Errors thrown by function turns, as `'<session>: <error>'`. The turn still ends. |

## `cliSource(options?): CliSource`

A Source for a terminal conversation.

```ts
const cli = cliSource({
  id: 'cli',                               // default 'cli'
  input: process.stdin,                    // optional: each line → a Trigger
  output: process.stdout,                  // optional: replies written as '[agent #main] text'
  actor: { id: 'me', kind: 'human' },      // default
  thread: 'main',                          // default thread
});
```

- Each line is a `message` Trigger `cli:line-<n>` from `actor`, `addressed: 'direct'`, on thread `cli:main`, replying to target `main`.
- A line `#topic text` goes to thread `cli:topic` with text `text`.
- `say(text, overrides?)` hands a line to the framework programmatically (after `start`).
- `sent` lists every message the framework sent, in order.

## `echoPlaybook`

A toy `Playbook` for tests and demos. `!echo <text>` starts it (`mode: 'auto'`). Stages: `received` → `echoed` (requires evidence `echo_text`) → `done`, or `received` → `gave_up` (dropped). `communication`: no ack, no progress messages, `maxWords: 50`.

## `memoryStore(options?): MemoryStore`

A `Store` in memory. Transactions run one at a time and roll back when the function throws. Documents go through the same codec as every durable store (JSON plus Dates), so data a durable store would refuse is refused here too.

```ts
import { memoryStore } from '@fyllo-agent/testing';

const store = memoryStore();                 // options: { clock?: () => Date } for lease expiry
// … run the framework …
const { triggers, threads, tickets, decisions, effects } = store.snapshot();

const second = store.connect();              // another handle on the same data, like a second process
```

- `snapshot()` returns copies of everything stored, for assertions. `effects` is in queue order and includes parked rows (`dueAt: null`, with `lastError`).
- `connect(options?)` opens another handle on the same data. Handles hold leases and are fenced separately, so two handles behave like two engine processes sharing one database. Use it for restart and failover tests.

## Store contract suite: `@fyllo-agent/testing/contract`

`storeContract(name, create)` registers the Vitest tests every `Store` must pass: document round trips with Dates, rollback, refused non-JSON documents, `listOpen`, the effect queue rules, and the lease with fencing. Run it from the test files of a store package. `vitest` is a peer dependency of this entry point.

```ts
import { storeContract } from '@fyllo-agent/testing/contract';
import { myStore } from './my-store.js';

storeContract('myStore', async () => {
  const url = await createEmptyDatabase();
  return {
    // A new handle per call, as a separate process would open it.
    open: async ({ clock } = {}) => myStore({ url, clock }),
    cleanup: async () => dropDatabase(url),
  };
});
```

The lease tests give each handle its own clock, so a store must take the lease-expiry clock as an option.
