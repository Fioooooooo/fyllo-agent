# `@fyllo-agent/testing` reference

```bash
pnpm add -D @fyllo-agent/testing
```

Test helpers for Fyllo applications: run your Sources, playbooks and Gate end to end without tokens. See [Testing your application](../testing.md) for a full walkthrough.

## `createHarness(options): Promise<Harness>`

`HarnessOptions` configures the engine, CLI and scripted turns.

```ts
const h = await createHarness({
  playbooks: [myPlaybook],          // required
  tools: [myTool],                  // optional: host tools, as in createFyllo
  scripts: [[turn1, turn2]],        // optional: Router and Worker scripts in session-open order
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
| `crash()` | Simulate `kill -9` of the engine process: its store handle and its runtime die where they are, mid-turn or mid-send. Nothing is stopped or released. |
| `restart({ scripts?, capabilities? })` | Start a new engine on the same store with a new fake runtime, as a restarted process would: the clock moves past the old engine's lease, the new engine takes it, recovers open tickets, and settles. `scripts` are the new runtime's scripts. |
| `fyllo`, `runtime` | The current engine and its fake runtime. Both are replaced by `restart()`. |
| `store`, `cli` | The database (`snapshot()` for assertions) and the CLI Source. Both survive `restart()`. |
| `events` | Every `DomainEvent`, in order, across restarts. |
| `stop()` | Stop the engine. |

Crash test: the worker posts a message and is still in its turn when the process dies. After the restart it gets the recovery note, and the message is not posted twice.

```ts
// crash.test.ts
import { createHarness, echoPlaybook, type Step } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';

const echo: Step = {
  tool: 'report',
  args: {
    state: 'ready', stage: 'echoed', summary: 'Echoed hello', message: 'hello',
    evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
  },
};
const done: Step = { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } };

test('a crash mid-turn sends nothing twice', async () => {
  const h = await createHarness({
    playbooks: [echoPlaybook],
    scripts: [[[echo, { until: new Promise(() => {}) }]]],   // the turn never ends by itself
  });
  await h.cli.say('!echo hello');   // h.say would wait for the turn to end
  await expect.poll(() => h.store.snapshot().tickets[0]?.messages[0]?.status).toBe('sent');

  h.crash();
  let note = '';
  await h.restart({
    scripts: [[(view) => {
      note = JSON.parse(view.messages[0]?.text ?? '{}').recovery;     // in the card
      return [echo, done];                                        // repeats itself, then finishes
    }]],
  });

  expect(note).toContain('- to cli:main: "hello"');
  expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
  expect(h.store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });
  await h.stop();
});
```

To crash at a precise point, call `h.crash()` from inside a stub, for example from a wrapped `h.cli.send` right after the original send returns: the message reached the person but the engine never recorded it, so the new engine sends it again with the same id and the Source must drop the repeat.

## `fakeRuntime(options?): FakeRuntime`

`FakeRuntimeOptions.scripts` contains one array of `Turn` values per session.

An `AgentRuntime` that plays scripted turns.

```ts
const runtime = fakeRuntime({
  scripts: [[turnA1, turnA2], [turnB1]],   // session-open order; arrays are copied per session
  capabilities: { inputConsumed: false },  // default: steer and inputConsumed on
});
```

- A message to an idle session starts a turn. Messages that arrive during a turn are played together in the next turn. `send` is idempotent on the message id.
- A turn is `Step[]` or `(view: TurnView) => Step[] | Promise<Step[]>`, with `TurnView = { messages, spec, context, history }`. `context` is `spec.context()` at the start of the turn.
- Like a model loop, the fake runtime calls `spec.context()` once per simulated model request: at the start of the turn and after each tool call. If it throws, the turn fails with a transient runtime `error`.
- `Step` is one of:
  - `{ tool: string; args: unknown }`: guarded, then invoked through the session's tool binding;
  - `{ text: string }`: the last text becomes the turn's `lastText`;
  - `{ error: string; transient?: boolean }`: the turn fails with a runtime `error` event (transient unless `transient: false`), no `turn.ended` follows, and later steps don't run;
  - `{ until: Promise<unknown> }`: the turn pauses until the promise settles or the runtime interrupts the turn. A never-settling promise lets crash tests hold a Worker mid-turn.
- Emits `turn.started`, `input.consumed` (when the capability is on), `tool.called` and `turn.ended`.

| `FakeRuntime` member | |
|---|---|
| `sessions` / `session(key)` | `FakeSession { key, spec, turns: TurnRecord[], closed }`. `session(key)` returns the latest session with that key (a relaunch reuses the key). |
| `TurnRecord` | `{ messages, calls: ToolCallRecord[], contexts, lastText?, unscripted?, error?, failed? }` (`contexts`: the volatile sections per simulated model request) (`failed`: a scripted `error` step ended it); `ToolCallRecord = { tool, args, allowed, result }` |
| `script(turns, key?)` | Append turns to an open session's script, or queue a script for a later session |
| `busy()` / `settle()` | Is a turn running or waiting? Wait until not. |
| `unscripted()` | Session keys of turns that found no script left |
| `scriptErrors()` | Errors thrown by function turns, as `'<session>: <error>'`. The turn still ends. |
| `kill()` | Simulate the process dying: no more events are emitted, turns stop where they are, `busy()` is false, and `send` and tool calls fail. Used by `harness.crash()`. |

## `scriptedModel(steps?): ScriptedModel`

Each step is a `ModelStep`. Inspect `RecordedRequest` entries in `model.requests`.

A `ModelClient` that answers from a script, one step per request: no model, no tokens. Pair it with `loopRuntime` from `@fyllo-agent/core` to test the real loop (guard, steering, events) or a whole application with the real runtime.

```ts
import { loopRuntime } from '@fyllo-agent/core';
import { scriptedModel } from '@fyllo-agent/testing';

const model = scriptedModel([
  { text: 'Looking.', toolCalls: [{ name: 'read', args: { resource: 'ticket/t1' } }] },
  (request) => ({ text: `I saw ${request.messages.length} messages.` }),   // decide from the request
  { error: 'rate limited' },                     // throws TransientError ({ transient: false }: PermanentError)
  { hang: true },                                // never answers; rejects when the request is aborted
]);
const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
```

- A step is `{ text?, toolCalls?, usage?, finish? }`, `{ error, transient? }`, `{ hang: true }`, or a function of the `ModelRequest` that returns a step. Tool call ids default to `call-1`, `call-2`, …; `usage` defaults to 1 input and 1 output token; `finish` defaults to `tool_calls` when there are tool calls, else `stop`.
- Steps are used in order across all sessions. When none is left, requests fail with `PermanentError`.
- `requests` records every request without its signal: `model`, `system`, `context` (the sections rendered for that request), `messages`, `tools`. `script(...steps)` appends steps; `remaining()` counts unused ones.

## `cliSource(options?): CliSource`

Use `CliSourceOptions` for the input stream, output stream and identity.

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

`snapshot()` returns a `MemorySnapshot`.

A `Store` in memory. Transactions run one at a time and roll back when the function throws. Documents go through the same codec as every durable store (JSON plus Dates), so they round-trip the same way.

```ts
import { memoryStore } from '@fyllo-agent/testing';

const store = memoryStore();                 // options: { clock?: () => Date } for lease expiry
// … run the framework …
const { triggers, threads, tickets, decisions, dispositions, toolCalls, effects } = store.snapshot();

const second = store.connect();              // another handle on the same data, like a second process
```

- `snapshot()` returns copies of everything stored, for assertions. `effects` is in queue order and includes parked rows (`dueAt: null`, with `lastError`).
- `connect(options?)` opens another handle on the same data. Handles hold leases and are fenced separately, so two handles behave like two engine processes sharing one database. Use it for restart and failover tests.
- `kill()` simulates the handle's process dying: every later call on it fails, and its leases are neither renewed nor released, so they expire after their `ttlMs`. The data and other handles are untouched. Used by `harness.crash()`.

## `fakeWorkspace(options?): FakeWorkspace`

`FakeWorkspaceOptions` configures the provider. Each recorded call is a `FakeWorkspaceCall`.

A `WorkspaceProvider` that keeps each ticket's files in memory, for tests of playbooks with a `workspace`.

```ts
import { fakeWorkspace } from '@fyllo-agent/testing';
import { PermanentError } from '@fyllo-agent/core';

const ws = fakeWorkspace({
  kind: 'git',                                   // default 'fake'; what the playbook's `workspace` names
  files: { 'src/app.ts': 'export const x = 1;' },   // every new workspace starts with these
  describe: 'A checkout of the app.',            // or (ticket) => string; default names the short name
  failPrepare: (ticket, attempt) => (attempt === 1 ? new PermanentError('no disk') : undefined),   // optional
});
const fyllo = createFyllo({ /* … */ playbooks: [fixer], workspaces: [ws] });
// … run the scenario …
ws.calls;            // [{ op: 'prepare', ticket }, { op: 'prepare', ticket }, { op: 'release', ticket, mode: 'destroy' }]
ws.files(ticketId);  // { 'src/app.ts': '…' }, or undefined once destroyed (or never prepared)
ws.state(ticketId);  // 'prepared' | 'kept' | undefined
```

Its tools, with the names and risk levels of `@fyllo-agent/workspace-git`'s file tools: `workspace_read_file` (`{ path }`, `read`; a missing file is a tool error) and `workspace_write_file` (`{ path, content }`, `draft`). The handle is `{ id: '<kind>-<shortName>', cwd: '/workspaces/<shortName>', env: {}, describe }`. `release(…, 'destroy')` removes the files; `'keep'` keeps them, and a later `prepare` returns them.

## `toolContext(overrides?): ToolContext` and `TEST_TICKET`

A `ToolContext` for calling a tool's `invoke` directly, without the framework.

```ts
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';

const ctx = toolContext({
  secrets: { get: async () => 'test-token-1' },          // default: get throws "secret '<name>' is not configured"
  redact: (text) => text.replaceAll('sk-test', '[REDACTED]'),   // default: returns text unchanged
});
const result = await tool.invoke({ issue: 7 }, ctx);
```

Defaults: `ticket: TEST_TICKET` (id `01TESTTICKET000000000000`, shortName `test-test-ticket-000000`, playbook `test`, stage `start`, status `open`, `data: {}`), a fresh `signal` that never aborts, `log: silentLogger`, no `workspace`, and `sources.read` that answers `{ error: 'not_found' }` for every resource. Any field you pass replaces the default. `invoke` called this way skips validation and the action policy: pass arguments in their validated shape, or call `tool.input['~standard'].validate(args)` first.

## Contract suites: `@fyllo-agent/testing/contract`

### `storeContract(name, create)`

The factory returns a `StoreUnderTest`. `storeContract(name, create)` registers the Vitest tests every `Store` must pass: document round trips with Dates, rollback, tool call records, `listOpen`, the effect queue rules, and the lease with fencing. Run it from the test files of a store package. `vitest` is a peer dependency of this entry point.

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

### `modelClientContract(name, create)`

The factory receives a `ModelContractScenario`.

Registers the Vitest tests every `ModelClient` must pass. `create(scenario)` returns a client whose model behaves as the scenario says. Connect each scenario to your client's mock layer (a mock provider, a fake HTTP server), so the suite runs without tokens:

| `scenario.kind` | The model must | The suite checks |
|---|---|---|
| `echo_last_message` | Answer with the text of the last message it received (user or tool result) | Text answers, and that a conversation with tool calls and results (also failed ones) translates both ways |
| `echo_prompt` | Answer with all system and context text it received, in order | `system` and `context` reach the model, in order |
| `tool_call` | Call tool `scenario.name` with `scenario.args` | The call comes back with an id, the name and the parsed arguments; `finish: 'tool_calls'` |
| `usage` | Answer "ok" with `scenario.inputTokens` / `outputTokens` | Usage is reported |
| `hang` | Never answer | Aborting the signal rejects the request |
| `fail` | Fail with HTTP `scenario.status` | 400 and 401 throw `PermanentError`; 429, 500 and 503 throw something else |

```ts
import { modelClientContract } from '@fyllo-agent/testing/contract';
import { myClient } from './my-client.js';
import { fakeServerFor } from './fake-server.js';   // your mock layer

modelClientContract('myClient', async (scenario) => {
  const server = await fakeServerFor(scenario);   // answers every request as the scenario says
  return myClient({ baseUrl: server.url, apiKey: 'test' });
});
```

### Sandbox suites

Install Vitest 5 or later. Import `sandboxBackendContract` and `sandboxedWorkspaceContract` from `@fyllo-agent/testing/contract` in a test file. Each factory returns a `SandboxBackendFixture`, which may also have `cleanup(): Promise<void>`.

| Suite | Async factory result | Checks |
|---|---|---|
| `sandboxBackendContract(name, create)` | `{ backend, credentialTypes? }` | Execution, files, lifecycle and optional credentials |
| `sandboxedWorkspaceContract(name, create)` | `{ backend, workspace }` | Repeated preparation and release through `withSandbox` |

If your Sandbox implements [`withCredentials`](core/workspace.md#credentials-for-one-operation), the suite checks both methods by default. For a fixture that enables only one, return `{ backend, credentialTypes: ['https'] }` or `{ backend, credentialTypes: ['ssh'] }`. The suite checks cancellation and the binding for each selected method. HTTPS uses a dummy account for `git.example.com`. SSH uses a temporary host file with a fake key and reads the staged file with a command inside the callback. No remote login is needed.
