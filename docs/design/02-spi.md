# 02 SPI: the interfaces applications implement

This document defines the contracts between the framework and the application. It builds on [01 Domain model](01-domain-model.md). The code is TypeScript and **illustrative**: names and shapes are proposals to refine while building the first scenario.

## Packages

```
@fyllo-agent/core              engine, domain model, protocol tools, playbook validation, scheduler, effects
@fyllo-agent/testing           in-memory store, fake runtime, scripted sources, scenario harness
@fyllo-agent/store-postgres    Store on Postgres (production)
@fyllo-agent/store-sqlite      Store on node:sqlite (local, single machine)
@fyllo-agent/runtime-ai-sdk    ModelClient on AI SDK (Claude, OpenAI, DeepSeek, OpenAI-compatible gateways)
@fyllo-agent/source-github     GitHub issues: reconcile polling + webhook nudges (token or GitHub App); /testing: a fake GitHub
@fyllo-agent/source-alertmanager  Alert webhook receiver
@fyllo-agent/source-chat-*     Slack / Feishu / DingTalk adapters
@fyllo-agent/workspace-git     a git checkout per ticket in a container (+ optional docker compose)
@fyllo-agent/web-ui            a panel (optional; later, name not final)
```

**Decision (v0.13):** Fyllo ships no playbook packages. A playbook is a team's policy and changes with it, so a package would be configured until nothing of it is left. The usage docs carry tested example playbooks (the GitHub bug fix first) that an application, or its coding agent, copies and adapts. An application keeps one file per playbook (`export default definePlaybook({ … })`, see [03](03-playbooks.md#definition)) and imports them in its entry file. A Source package ships the integration only: events in, messages out, and later the host tools for that system.

**Decision:** `@fyllo-agent/core` depends on no vendor SDK. Adapters are separate packages, so applications install only what they use.

**Installing.** An application picks the packages it needs. Installing `@fyllo-agent/core` installs no adapter. For example, an application that calls a model through an internal OpenAI-compatible gateway installs:

```bash
pnpm add @fyllo-agent/core @fyllo-agent/runtime-ai-sdk ai @ai-sdk/openai-compatible
```

- **Lockstep versions.** All `@fyllo-agent/*` packages are released together with the same version number, so any core version works with the adapters of the same version.
- **Peer dependencies.** An adapter declares the third-party SDK it wraps (here `ai`) as a peer dependency, so the application controls that SDK's version. The application also installs the provider package for its model; only the application knows which one that is.
- **Later:** a starter package or a `create-fyllo-agent` scaffolder can bundle common choices. Neither changes core.

## Assembly

```ts
import { createFramework, loopRuntime } from '@fyllo-agent/core';
import { aiSdkClient } from '@fyllo-agent/runtime-ai-sdk';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

const gateway = createOpenAICompatible({ name: 'gateway', baseURL: '…', apiKey: process.env.GATEWAY_KEY });

const fyllo = createFramework({
  store: postgresStore({ pool }),
  runtime: loopRuntime(aiSdkClient({ providers: { gateway } }), { /* … */ }),
  sources: [githubSource({ /* … */ }), alertmanagerSource({ /* … */ }), feishuSource({ /* … */ })],
  gate: allowlistGate({ /* … */ }),
  workspaces: [gitWorkspace({ /* … */ }), observabilityWorkspace({ /* … */ })],
  tools: [...githubTools, ...observabilityTools, ...opsActions],
  playbooks: [bugfix, incident],       // each from its own file: export default definePlaybook({ … })
  roles: {
    router: { model: { provider: 'gateway', id: '…' } },   // provider = a key in aiSdkClient's providers
    worker: { model: { provider: 'gateway', id: '…' } },
  },
  scheduler: { slots: 4, reserved: { urgent: 1, human: 1 } },
  observers: [auditLog(), metrics()],
  secrets: vaultSecrets({ /* … */ }),  // a SecretResolver, or a record { NAME: value }; ToolContext.secrets
  redact: { values: [/* … */], patterns: [/* … */] },   // more to redact (05, Credentials)
});

await fyllo.start();  // takes the engine lease, starts sources, recovers state
// …
await fyllo.stop();   // stops sources, lets turns finish (bounded), releases the lease

await fyllo.disposition(triggerId);                  // what happened to one Trigger
await fyllo.decisions({ kinds: ['would_accept'], playbook: 'bugfix', since, limit: 100 });  // newest first
await fyllo.trigger(triggerId);                      // a stored Trigger
```

**Decision (v0.13):** the framework exposes read-only queries over what it recorded: `disposition(triggerId)`, `decisions(query)` (filters `kinds`, `playbook`, `since <= at < before`, `limit`; newest first by `at`, then `id`) and `trigger(id)`. They are what a review of `observe` mode needs in M2, and what a panel builds on later.

## Common types

```ts
type SourceId = string;
type ThreadRef = `${SourceId}:${string}`;
type TriggerId = `${SourceId}:${string}`;
type TicketId = string;

interface Actor {
  id: string;                        // identity on its Source
  kind: 'human' | 'bot' | 'system';
  name?: string;
}

interface ChannelAddress {
  source: SourceId;
  target: string;                    // source-defined: 'org/repo#123', 'chat:oc_xxx/thread:om_yyy'
  replyTo?: string;                  // message to reply under, when the Source supports it
}

interface Disposable { dispose(): void | Promise<void> }
```

## Source

```ts
interface Source {
  readonly id: SourceId;             // instance id, e.g. 'github-main'
  readonly kind: string;             // implementation, e.g. 'github'

  start(ctx: SourceContext): Promise<void>;
  stop(): Promise<void>;

  /** Write side. Must be idempotent on msg.id (the framework may retry). */
  send(msg: OutboundMessage): Promise<SendResult>;

  /** Optional: lazy access to long content (full issue, thread history, attachments). */
  read?(ref: ResourceRef, page: PageRequest, options: { signal: AbortSignal }): Promise<ResourcePage | null>;
  /** Required with `read`: the Thread a ref belongs to, without I/O; undefined when none. */
  threadOf?(ref: ResourceRef): ThreadRef | undefined;

  /** Optional: start or stop watching a thread that normal intake would not cover. */
  follow?(thread: ThreadRef): Promise<void>;
  unfollow?(thread: ThreadRef): Promise<void>;
}

interface SourceContext {
  /** Hand an event to the framework. Idempotent by trigger.id. */
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  /** Persistent key-value state for this Source instance (cursors, etags). */
  state: KeyValue;
  /** Register HTTP routes (webhooks, interactive callbacks). From M6, with the framework's HTTP server. */
  http: HttpRouter;
  /** Periodic work (reconcile polling). Errors are counted toward the Source's health. */
  every(ms: number, task: () => Promise<void>): Disposable;
  /** Threads currently subscribed by live Tickets (for targeted polling). */
  followedThreads(): Promise<ThreadRef[]>;
  health: HealthReporter;
  log: Logger;
}

interface TriggerInput {
  id: TriggerId;
  kind: string;                       // source-defined: 'issue.opened', 'pr.merged', 'alert.firing', 'message'
  threads: ThreadRef[];               // first one is primary
  actor: Actor;
  addressed: 'mention' | 'direct' | null;   // did it address the agent?
  title?: string;                     // one line: what it is about (the issue's or alert's title), v0.28
  text: string;                       // human-readable body (may be long; the framework caps it in cards)
  at: Date;
  replyTo: ChannelAddress[];
  data?: Record<string, unknown>;     // structured payload for playbook match/correlate (labels, severity, service…); JSON values and Dates only
  links?: ThreadRef[];                // threads this event references (correlation, adds context only)
  approval?: { approvalId: string; decision: 'approve' | 'deny'; comment?: string }; // from interactive messages
}

interface OutboundMessage {
  id: string;                         // stable, framework-generated
  to: ChannelAddress;
  text: string;                       // already length-limited by the framework
  ticket?: TicketId;
  actions?: { id: string; label: string; style?: 'primary' | 'danger' }[];  // approve/deny buttons
  format?: 'plain' | 'markdown';
}

type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; retry: boolean; gone?: boolean; reason: string };   // gone: the destination can never receive it
```

**Decision (v0.28): a Ticket's title.** A Ticket created from a Trigger is titled `trigger.title` when it is set and not blank, otherwise the first line of `text`; at most 80 characters. The title gives the short name ([01](01-domain-model.md)), and so the branch and directory names, and the Mandate's scope. A Trigger's text says what happened, which is not always what it is about: a label event's text is `labeled bug`, a comment's is the comment. A Source whose events belong to an object with a name (an issue, an alert) sets `title` to that name on every kind; a chat message has no such name and leaves it out. `receive` rejects a `title` that isn't a string.

```ts
/** Source-defined, e.g. 'org/repo#123', 'org/repo#123/comment/456'. Read as `source/<sourceId>/<ref>`. */
type ResourceRef = string;

/** As the worker asked; the Source applies the defaults. */
interface PageRequest {
  offset?: number;                    // characters for text, items for lists
  limit?: number;
}

type ResourcePage =
  | { offset: number; total: number; text: string; next?: number }              // characters
  | { offset: number; total: number; items: ResourceItem[]; next?: number };   // in time order

interface ResourceItem {
  id?: string;
  at?: Date;
  from?: string;                      // 'name (human)'
  kind?: string;
  text: string;                       // a preview; cut at 300 characters with `read` set
  read?: string;                      // a full read pointer, e.g. 'source/github-main/org/repo#123/comment/456'
}

/** Values are documents: JSON values plus Dates. */
interface KeyValue {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}
```

**Decision (v0.13):** `state` is stored in the Store's `kv` under `source/<sourceId>/<key>`, one transaction per call. It survives restarts and a standby takeover, and two Source instances never share keys.

**Decision (v0.13):** until the framework runs an HTTP server (`http`, M6 in [08](08-roadmap.md)), a Source that takes webhooks exposes a framework-independent handler, such as `githubSource(…).webhook({ headers, body })` returning `{ status }`, and the application mounts it on its own server. A Source must not depend on webhooks for completeness anyway (rule 5).

**Decision (v0.25): reading through a Source.** A worker reads Source content as `source/<sourceId>/<ref>`, with the same `read` tool as everything else ([04](04-engine.md#workers)). What it may read stays its own ticket's world:
- **Scope by Thread.** A Source with `read` also implements `threadOf(ref)`: the Thread a ref belongs to, worked out from the ref alone (no request). The framework calls `read` only when that Thread is one of the ticket's Threads (an `owner` or `context` Subscription); for any other ref, an unknown Source, or a Source without `read`, the answer is `not_found` and no request is made. `createFramework` refuses a Source that has one of `read` and `threadOf` without the other.
- **The Source checks what it returns.** `read` returns `null` when the ref names nothing, and also when the object exists but doesn't belong to the Thread `threadOf` gave (a comment id from another issue). The framework then answers `not_found`. Pointers in a page are full read pointers and pass the same check when the worker follows them.
- **A Thread's own object.** The ref equal to a Thread's key (its `ThreadRef` without `<sourceId>:`) names the Thread's object on its Source as it is now: for `github-main:org/repo#123`, `source/github-main/org/repo#123` is the issue. So the framework adds a `source` pointer next to `thread/<ref>` in the assignment card and in `ticket/<id>` for every Source with `read`. `thread/<ref>` is what the Source recorded as Triggers; `source/…` is what the system holds now (edits, history from before the Source started).
- **Pages.** The Source applies the defaults of `read`: 8,000 characters for text, the latest 20 items for lists when no `offset` is given. Core exports `textPage(text, page)` for a Source that has the whole text, and `itemPreview(text)` for an item's text (300 characters, then `… (<length> chars)`). The framework checks the page's shape, redacts it like every tool result ([05](05-safety.md#credentials)), then caps it (20,000 characters, 50 items, each item's text at 300 characters unless `itemPreview` already cut it). `offset`, `total` and `next` stay the Source's numbers, counted before redaction. Redaction sees one page at a time: a secret that the Source's own page boundary cuts is redacted only where a pattern still matches the piece, the same as for any paged tool output.
- **Failures.** A Source that throws (network, rate limit, a `TransientError`) makes `read` answer `unavailable` with a short reason, so the model can try again later; `read` itself never fails the turn. `read` is a query: no effect, no record, and the turn's signal reaches the Source.

**Rules for Source implementers**

1. Give every event a stable id that survives refetching (webhook redelivery and polling must produce the same id).
2. Drop events authored by the agent's own identity.
3. Never decide authority. Report the actor faithfully and let the Gate decide.
4. Put routing-relevant facts in `data` (labels, severity, service) so playbooks can match without an LLM.
5. Webhooks give freshness; a reconcile poll gives completeness. Use both when the system allows.
6. Raise `TransientError` for retryable failures and `PermanentError` for invalid input. Return `gone: true` when a destination is deleted or locked.
7. Make `send` idempotent on `msg.id`. After a crash between a successful `send` and the framework recording it, the framework calls `send` again with the same message. If the target system has no idempotency key, check for the message before posting (for example a hidden marker with the id in the comment body).
8. With `read`, implement `threadOf` without I/O, and return `null` for anything that doesn't belong to that Thread.

## Gate

```ts
interface Gate {
  admit(trigger: Trigger, ctx: GateContext): Admission;
}

interface GateContext {
  threadHasLiveTicket: boolean;
}

type Admission =
  | { strength: 'explicit'; reason: string }   // a person with authority asked
  | { strength: 'inferred'; reason: string }   // may become work under a playbook in observe/auto mode
  | { strength: 'none'; reason: string };
```

The framework ships `allowlistGate`:

```ts
allowlistGate({
  'github-main': { humans: ['alice', 'bob', 'tester1', 'tester2'], bots: ['dependabot[bot]'] },
  'alerts-prod': { systems: 'inferred' },
  'feishu':      { humans: ['ou_…'], requireMention: true },
})
```

The Gate is pure and synchronous. It cannot call an LLM or the network. It gets its configuration when it is constructed (as `allowlistGate` does), so the engine passes no configuration in `GateContext`.

## AgentRuntime

The hardest interface. Runtimes differ in whether messages can be injected into a running turn, whether sessions persist, and which built-in tools exist. The interface has a small required core and optional **capabilities**.

```ts
interface AgentRuntime {
  readonly capabilities: RuntimeCapabilities;

  /** Create or reattach. Idempotent on spec.key. */
  openSession(spec: SessionSpec): Promise<SessionHandle>;

  /** Deliver a message. Idempotent on msg.id.
   *  'steer' = into the running turn if possible; 'queue' = next turn. Falls back to queue without the capability. */
  send(session: SessionHandle, msg: AgentMessage, mode: 'steer' | 'queue'): Promise<void>;

  /** Stop the current turn (used on stop, limit exceeded, shutdown). */
  interrupt(session: SessionHandle): Promise<void>;

  close(session: SessionHandle): Promise<void>;

  /** Runtime events. The framework converts them into engine commands. */
  onEvent(handler: (e: RuntimeEvent) => void): Disposable;
}

interface RuntimeCapabilities {
  steer: boolean;              // inject into a running turn
  resume: boolean;             // sessions survive process restarts
  builtinTools: string[];      // e.g. ['shell', 'read', 'edit', 'grep'] provided by the harness itself
  subagents: boolean;
  usage: boolean;              // reports tokens/cost
  inputConsumed: boolean;      // can report when a delivered message entered the model's context
}

interface SessionSpec {
  key: string;                         // 'router:7', 'worker:<ticketId>'
  role: 'router' | 'worker';
  model?: { provider: string; id: string; effort?: string };   // omitted: the runtime's default
  system: PromptSection[];             // stable sections, assembled by the framework (see 04)
  context(): Promise<PromptSection[]>; // volatile sections (stage, policy): call before every model request
  tools: ToolBinding[];                // host-side tools; invoke(args, { signal }) runs in the framework process
  builtinTools: string[];              // subset of capabilities.builtinTools enabled for this session
  workspace?: WorkspaceHandle;         // cwd, env for builtin tools
  guard: ToolGuard;                    // MUST be called before every tool call, builtin or host-side
}

interface PromptSection { name: string; text: string }   // Markdown with its own heading

interface AgentMessage { id: string; text: string; images?: ImageRef[] }

type RuntimeEvent =
  | { type: 'turn.started'; session: string }
  | { type: 'input.consumed'; session: string; messageId: string }
  | { type: 'turn.ended'; session: string; lastText?: string }
  | { type: 'tool.called'; session: string; tool: string; ok: boolean }
  | { type: 'usage'; session: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd?: number }
  | { type: 'error'; session: string; transient: boolean; message: string };

type ToolGuard = (call: { session: string; tool: string; args: unknown }) =>
  Promise<{ allow: true } | { allow: false; reason: string }>;
```

**Adapter requirements**

- The guard is **mandatory**. A runtime that cannot intercept its built-in tools may expose none (`builtinTools: []`). Its workers then get only host-side tools.
- `send` must be idempotent: deduplicate by `msg.id` against the session's history.
- Without `inputConsumed`, the framework treats every Input delivered before `turn.ended` as consumed at turn end.
- Without `resume`, the framework recreates the session on restart and sends a recovery note built from the stored Ticket ([04](04-engine.md)).

**Decision:** the worker's model is resolved in this order: the playbook's `model`, then `roles.worker.model`, then the runtime's default. When none is set, `SessionSpec.model` is omitted. A runtime without a default model refuses `openSession` with `PermanentError`, which parks the `launch` effect and shows on the Ticket as Attention.

**Two kinds of runtime**

- A **model client** only calls a model. Fyllo's loop helper (below) wraps it into a full `AgentRuntime`. v1 ships one: `@fyllo-agent/runtime-ai-sdk`.
- A **harness** has its own agent loop and built-in tools (shell, file editing), e.g. the Claude Agent SDK. It implements `AgentRuntime` directly, as a separate adapter package. Not in v1.

| Capability | AI SDK via the loop helper (v1) | Claude Agent SDK (harness, later) |
|---|---|---|
| steer | loop helper injects between steps | streaming input |
| resume | loop helper keeps the transcript in the Store | session resume by id |
| builtinTools | none (host-side tools only) | Read/Edit/Bash/Grep/… |
| guard | loop helper, before every tool call | `canUseTool` / hooks |
| usage | yes, per step | yes |

### Model clients and the loop helper

**Decision:** `@fyllo-agent/core` includes a **loop helper**, `loopRuntime(client, options)`. It turns any `ModelClient` into a full `AgentRuntime`: steering, the guard, interrupts, budgets, events and transcripts stored for resume all come from the loop helper, not from the model client.

```ts
// @fyllo-agent/core. Fyllo's own types, no dependencies.
interface ModelClient {
  /** One model step. Never runs tools and never loops. Throws TransientError / PermanentError. */
  complete(req: {
    model: { provider: string; id: string; effort?: string };
    system: PromptSection[];           // stable sections: the client may mark their end for caching
    context: PromptSection[];          // volatile sections for this request, placed after `system`
    messages: ModelMessage[];          // user | assistant (text, tool calls) | tool (result, isError?)
    tools: ModelToolSchema[];          // name, description, JSON schema
    signal: AbortSignal;               // interrupt
  }): Promise<{
    text?: string;
    toolCalls: { id: string; name: string; args: unknown }[];
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd?: number };
    finish: 'stop' | 'tool_calls' | 'length' | 'error';
  }>;
}

function loopRuntime(client: ModelClient, options?: { model?: ModelRef; maxSteps?: number; log?: Logger }): LoopRuntime;
```

**Decision (v0.10): sections, not a string.** `system` and `context` stay separate `PromptSection[]`, so a client can put a cache breakpoint after the stable sections and keep the volatile ones out of the cached prefix. A string would break the cache on every stage change.

**Decision (v0.10): the M1 loop helper.**

- Per turn: call `context()`, request one step, run the tool calls in order (guard first; a refused or unknown tool, one that throws, or a result with `isError` becomes a tool result with `isError`; `invoke` gets the turn's abort signal), repeat until a step has no tool calls. `turn.ended` carries the last text.
- Steering: a `steer` message that arrives during a turn joins the conversation before the next request; a `queue` message starts the next turn. `input.consumed` is emitted when a message joins the conversation.
- `usage` is emitted after every step. `maxSteps` (default 50) caps the steps of one turn; reaching it fails the turn with a permanent `error`.
- Errors: a `PermanentError` from the client is permanent; anything else, and `finish: 'error'`, is transient. A failed turn emits `error` instead of `turn.ended`, and the session takes no more messages until the framework closes and reopens it. `interrupt` aborts the request and ends the turn normally.
- The model is `SessionSpec.model`, else `options.model`; with neither, `openSession` throws `PermanentError`.
- Transcripts live in memory: `capabilities.resume` is false. After a restart the framework opens a fresh session with a recovery note ([04](04-engine.md#recovery)). Stored transcripts and resume come later.
- `LoopRuntime` adds `busy()` and `idle()` for tests and graceful shutdown.

**Decision:** v1 ships one model client, `@fyllo-agent/runtime-ai-sdk`, built on [AI SDK](https://ai-sdk.dev). AI SDK handles provider differences, streaming, tool-call parsing and retries; Fyllo keeps the loop. Rules for the adapter:

- **One step per call.** The adapter makes one AI SDK call per `complete()` and passes tools without `execute`, so AI SDK returns tool calls instead of running them. AI SDK's own multi-step loop is not used, because the guard, steering, `input.consumed` and budget checks must run between steps.
- **AI SDK types stay inside the adapter.** Core and the SPI use only Fyllo's types; the adapter translates. Replacing AI SDK, or adding a plain `fetch` client for an internal gateway, then touches one package.
- **`ai` is a peer dependency** (`^7`); provider packages (`@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`, …) are installed by the application and passed to `aiSdkClient({ providers })`, keyed by `ModelRef.provider`.
- **Verified against `ai` 7.0.181 and 7.0.187 (v0.11).** A tool without `execute` comes back as a tool call with `finishReason: 'tool-calls'`, and the default stop condition is one step (`isStepCount(1)`; the adapter sets it anyway). AI SDK 7 calls the system prompt `instructions` and accepts an array of system messages, each with its own `providerOptions`.
- **Decision (v0.11): prompt layout.** Two system messages: the stable sections, then the context sections. `stableSystemOptions` puts provider options (an explicit cache breakpoint) on the first one only. OpenAI-compatible APIs cache prefixes automatically.
- **Decision (v0.11): effort** maps to AI SDK's provider-neutral `reasoning` setting (`none` … `max`; `reasoning_effort` on OpenAI-compatible APIs). Another value is a `PermanentError`.
- **Decision (v0.11): invalid tool calls.** A call AI SDK marks invalid (unparsable arguments, unknown tool) is passed to the loop unchanged, which answers it with an error result; the model can retry. Sent back in the conversation, unusable arguments become `{}`.
- **Decision (v0.11): errors.** AI SDK retries inside the step (`maxRetries`, default 2); then the last `APICallError` is classified: 400, 401, 403, 404, 405, 413, 422 are permanent, other statuses and network errors transient. Errors in the request or setup (invalid prompt, unknown model, missing API key) are permanent. An abort passes through.
- **Contract tests.** The adapter runs the suite through `@ai-sdk/openai-compatible` against a local fake chat-completions server, so the provider's real translation is covered. An opt-in live test runs the echo playbook against a real model when `FYLLO_LIVE_BASE_URL`, `FYLLO_LIVE_API_KEY` and `FYLLO_LIVE_MODEL` are set. `@fyllo-agent/testing/contract` provides `modelClientContract(name, scenario => client)`. The adapter's test connects each scenario to its own mock layer (a mock provider, a fake server): echo the last message, echo the prompt sections (order checked), return a tool call, report usage, hang until aborted, fail with 400/401 (must be `PermanentError`) or 429/500/503 (must not be). Echo scenarios check the translation both ways without tokens. Every model client must pass it; run it again on each AI SDK upgrade.

## Workspace

```ts
interface WorkspaceProvider {
  readonly kind: string;                                    // a playbook's `workspace` names it: 'git', 'observability'
  readonly tools?: ToolDefinition[];                        // tools the worker gets with this workspace
  prepare(ticket: TicketInfo, signal: AbortSignal): Promise<WorkspaceHandle>;   // idempotent per ticket
  release(ticket: TicketInfo, mode: 'keep' | 'destroy'): Promise<void>;          // idempotent; also when never prepared
}

interface WorkspaceHandle {
  id: string;
  cwd?: string;                        // the working directory its tools (and a harness's built-in tools) use
  env: Record<string, string>;         // non-secret variables only
  describe: string;                    // shown to the worker: what is here, how to run the app and tests
}
```

A workspace defines what the worker can touch without asking. It never contains production credentials ([05](05-safety.md)).

**Decision (v0.21): the lifecycle.**

- **Prepare.** A playbook with `workspace` gives its Ticket a workspace record (`kind`) when the Ticket is created. The accept queues `prepare_workspace` before `launch`, both on the session's order key (`<ticket>:session`), so the workspace is ready before the worker starts. It calls `prepare(ticket, signal)` (the signal aborts when the engine stops) and records `WorkspacePrepared` (handle `id`, `cwd`) on the Ticket. Every `launch` calls `prepare` again: it is idempotent per ticket, so it returns the existing workspace and rebuilds what is missing after a restart (a removed container). The handle reaches the session (`SessionSpec.workspace`), every host tool (`ToolContext.workspace`) and the prompt (`describe`, section 5 in [04](04-engine.md#prompt-assembly)). A failure follows the effect rules: a transient one retries; a permanent one parks the effect, and the Ticket shows `needs_person/blocked`. An invalid handle (no `id`, no `describe`, no `env`) is a permanent failure.
- **Release.** When the Ticket ends, `release_workspace` is queued on the session's order key with the mode for its outcome: `done`, `dropped` and `closed` **destroy** (the work is finished or not wanted); `failed` and `stopped` **keep** (a person may want to look). It never runs under a turn: while the worker's last turn still runs in this process, the effect waits (`Later`), and the turn's end queues it again, due at once. After a crash nothing runs, so it goes ahead. The Ticket records `WorkspaceReleased` with the mode, and a released workspace is not released again.
- **The provider's side:** `prepare` returns the same workspace for the same ticket, also after `keep` (the kept work); after `destroy` it makes a new one. `release` is idempotent in both modes and succeeds for a ticket that was never prepared. The contract suite in `@fyllo-agent/testing/contract` checks this for every provider.
- **Tools and startup checks:** a worker gets its playbook's `tools` plus its workspace's `tools`, all through the same binding (validation, risk, policy, ledger, redaction). `createFramework` refuses duplicate `kind`s, a playbook naming an unknown kind, a workspace tool whose name is already taken, and a playbook that lists a workspace's tool in its own `tools` (it comes with the workspace).
- **Built-in runtime tools** (`builtinTools`, a harness's shell or editor) need a `workspace` and must be among the runtime's `capabilities.builtinTools`; otherwise `createFramework` refuses to start. The session gets them and the guard allows them. A shell inside a workspace counts as `draft` ([05](05-safety.md#risk-levels)) only because the workspace makes that true, so without one there are none. Ledger entries and a risk level for built-in calls come with the first harness adapter (after v1); v1's runtime has none.

**Decision (v0.17): a workspace brings its tools.** With a runtime that has no built-in tools (the AI SDK runtime), reading, editing and running code are host tools. A `WorkspaceProvider` declares them in `tools`; every worker on a playbook with that `workspace` gets them, next to the playbook's own `tools`. Their `invoke` acts on `ctx.workspace` and never sees credentials. A harness with its own built-in tools can use `cwd` instead.

**Decision (v0.17, revised in v0.22): `@fyllo-agent/workspace-git`** (kind `git`):

- **Which repository.** The provider's `repository` option: a URL, or a function of the ticket that returns `{ url, base? }`. `base` is the branch the work starts from; by default the repository's default branch.
- **On the host,** a bare mirror per repository (branches and tags only), fetched when a ticket's checkout is made, with credentials from a host-side function the application passes in (`credentials(url) → { username, password } | undefined`; `@fyllo-agent/source-github` provides one built on its token or GitHub App auth, `githubSource(…).gitCredentials`, for its watched repositories only (v0.26)). Credentials reach git through `GIT_ASKPASS` for that one command; they are never written into a configuration or a URL, and a repository URL that carries a password is refused. Credentials never enter a workspace.
- **Per ticket, a clone (v0.22),** not a `git worktree`: a local clone of the mirror (objects hardlinked, so it is cheap) on the branch `<branchPrefix><ticket short name>` (default prefix `fyllo/`) from `base`, with `origin` set to the repository URL; when the repository already has that branch (pushed before, the Ticket resumed), the clone continues it. A linked worktree's `.git` points into the mirror, so git doesn't work in a container that mounts only the worktree; with the mirror mounted too, one ticket's commands could rewrite every other ticket's branches. The clone is made in a temporary directory and renamed when complete, so a crash leaves no half-made checkout. Next to it, a per-ticket home directory (`HOME` for commands, with a git identity for commits). `release` with `destroy` removes both; with `keep` it stops what runs and keeps the files.
- **The checkout belongs to the worker (v0.22).** The worker's commands control everything in it, `.git/config` and hooks included, so the host never runs git inside a checkout once it is made, and never reads one as a repository either (v0.26, see Pushing). The file tools read and write files directly, resolving symlinks: a path whose real location is outside the checkout is refused, and the file tools don't write inside `.git`. **(v0.23)** A command running at the same moment could swap a directory for a symlink between that check and the access, so the file tools open the file without following a final symlink and check where the opened file really is (Linux: `/proc/self/fd`); a file they created outside is removed again. Search runs `grep` (not `git grep`) where the commands run: in the container it sees only the checkout.
- **Commands run in a container per ticket,** started through the `docker` CLI, so the provider uses whatever Docker endpoint the host is configured for (`DOCKER_HOST` or the current context). Access to that endpoint is root-equivalent on its host; the usage guide says so. The container mounts the checkout and the home directory and runs as the host user's uid and gid, so the host can still read, push and delete the files. `isolation: 'none'` runs commands on the host in the checkout, without a container: only for tests and single-user trials, and the guide says that too. Either way a command gets a clean environment, never the engine's (which holds secrets): `PATH`, the per-ticket `HOME`, `GIT_TERMINAL_PROMPT=0`, and the provider's `env` (non-secret).
- **The container (v0.23):** `isolation: { container: { image, network?, cpus?, memory?, pidsLimit?, docker? } }`. One per ticket, named `fyllo-<short name>` and labelled with the workspace id and the provider's root (a container of that name from another root is refused). Its main process is an idle shell, with `--init`; commands run with `docker exec`. It runs with every capability dropped, `no-new-privileges`, limits on CPU (default 2), memory (default 4g) and processes (default 1024), and the network `none` by default: an application that needs to install dependencies chooses a network that reaches its registries and not production. The image provides the toolchain, `sh`, `git` for commits and GNU `grep` for search. Bind mounts name host paths, so the Docker daemon must run on the same machine as the engine. `prepare` starts a stopped container and creates a missing one; a command that finds its container stopped or gone starts it once. A missing image is a permanent failure. Background processes keep running between commands (a server for the tests), until the release: `keep` stops the container (`docker stop`; a later `prepare` starts it), `destroy` removes it.
- **Stopping a command (v0.23).** At the time limit or on interrupt the command's whole process group gets `SIGTERM`, then `SIGKILL` 2 s later. In a container, the process `docker exec` starts leads its own process group and reports its pid first, and the group is killed with the shell's `kill` through another `docker exec` (killing the local `docker` process would leave it running). With `isolation: 'none'` the group is also killed when the command ends, so nothing it started outlives it on the host.
- **Pushing (v0.26).** `GitWorkspace.push(ticket, { signal })` pushes the ticket's branch, host-side, and `GitWorkspace.checkout(ticket)` tells what a ticket's checkout was made from (`url`, `base`, `baseCommit`, `branch`, `startedFrom`; `undefined` without one), from the record the provider keeps outside the checkout. v0.22 had the host `git fetch` from the checkout into the mirror; checked against git 2.47, that isn't safe: a fetch from a local repository follows its redirects, a `.git` file saying `gitdir: <another repository>` and `objects/info/alternates`, so a worker could have another repository on the host (another ticket's checkout, the mirror of a private repository) pushed to its branch. Checking those files first doesn't close it, since a background process can change them during the fetch. So the push goes through a bundle:
  1. **In the workspace,** where the worker's commands run (the same runner and clean environment as `workspace_exec`, in the container): `git bundle create $HOME/.fyllo/push.bundle refs/heads/<ticket branch> ^<base commit>`. Any redirect there reaches only what the container sees. An empty bundle means there is nothing new to push.
  2. **On the host,** the bundle file is opened the way the file tools open files (no final symlink, the opened file checked to be inside the ticket's home) and copied, at most 1 GiB, into the ticket's directory, which no container mounts.
  3. **In the mirror** (under its lock): `git bundle verify`, then a fetch of `refs/heads/<branch>` from the copy into a private ref `refs/fyllo/push/<short name>` with `transfer.fsckObjects`. A bundle is data, a header and a pack; nothing in it is run or followed.
  4. `git push origin refs/fyllo/push/<short name>:refs/heads/<branch>` with `credentials`, **fast-forward only**: a branch that changed on the remote (a person pushed to it), or history the worker rewrote, is refused with the reason. On success the mirror's `refs/heads/<branch>` follows, so a resumed ticket continues from what was pushed.
  The result: `{ url, branch, commit, created, upToDate }`. Only the ticket's own branch is pushed, never one the worker names. Failures the worker can act on (nothing to push, refused as not a fast-forward, a missing or oversized bundle, no checkout) are a `GitPushError` with a `code`; the hosting tool shows them as tool errors. Forcing a push, and bringing a remote change into the checkout (the workspace has no network), come with pull request reviews ([08](08-roadmap.md), M5). The image needs `git`, which commits need anyway. With `isolation: 'none'` the bundle is made on the host, like every command in that mode.
- **Docker compose (v0.22, settled in v0.24),** optional, with containers: `compose: { file } | { repositoryFile }` plus `env` and `waitSeconds`. A compose project per ticket, named like its container (`fyllo-<short name>`), run by the provider on the host. Its compose file comes from the application's configuration (an absolute host path) or from the repository: the file's directory at the commit the work started from (reviewed code, like a CI configuration), extracted from the mirror into the ticket's directory, which no container mounts. Never from the checkout as it is now: the worker could edit that one to mount the host's files or run privileged. `docker compose` runs with a clean environment (how to reach Docker, and the compose `env`), because it fills `${…}` from its environment and the engine's holds secrets. Before `up`, the normalized config (`docker compose config`) is checked, and a violation is a permanent failure: images only (no `build`, which would run the repository's Dockerfiles on the daemon); no `privileged`, host namespaces, `network_mode`, added capabilities, devices or unconfined security options; no published `ports` and no fixed `container_name`; bind mounts, secret and config files only from the compose file's directory (symlinks resolved); no external networks, volumes, secrets or configs; only the default network. An override file makes that network `internal`: the services reach each other and the ticket's container, nothing else. The ticket's container starts on the project network (and, with a chosen `network`, is connected to that as well, for registries); it reaches the services by name, and the workspace description names them. `up --wait` before the container starts; `prepare` brings both back after a restart; `keep` stops the services, `destroy` removes the project with its volumes. The services run the base commit's configuration: the worker changes code, not its services.
- **Its tools:** `workspace_list_files`, `workspace_read_file`, `workspace_search` (`read`), `workspace_write_file`, `workspace_edit_file` (`draft`; replaces a text that occurs exactly once, or every occurrence when asked) and `workspace_exec` (a command in the ticket's container). `workspace_exec` has a time limit (default 120 s, at most 600 s; at the limit, or when the turn is interrupted, its whole process group is killed). Its result starts with the exit code and the output's last 3,000 characters, then repeats the whole output (cut in the middle beyond 200,000 characters), so the model sees the end inline and can `read` the rest. `workspace_exec` is `draft`: the workspace makes that true by holding no secrets and having no route to production. It refuses `blockedCommands` (default: `git push`, `ssh`, `scp`, `sftp`, `kubectl`, `helm`, `gh`, cloud CLIs, `terraform`), matched by command name at the start of each simple command, after variable assignments and wrappers such as `env`, `sudo` and `nohup`. The match is best effort: it stops mistakes, not an adversary; the guarantees are no credentials and no route to production. Pushing is a host tool of the git hosting's package (`github_push_branch`), built on the provider's `push` below.

## Tools

Tools run **host-side** in the framework process, not in the model's sandbox. Credentials therefore stay out of the model's context.

**Kinds of tools.** A worker's tool list ([03](03-playbooks.md#how-a-playbook-reaches-the-agents)) mixes four kinds. Only the second and third use `ToolDefinition`:

| Kind | Written by | Examples |
|---|---|---|
| Protocol tools | Core; always present, never replaced ([04](04-engine.md#workers)) | `report`, `ack`, `handback`, `read` |
| Host tools | The application, through `ToolDefinition` | anything specific to a deployment |
| Host tools in Fyllo's packages | An adapter package, through the same `ToolDefinition`; the application registers them, or a workspace brings them | the GitHub tools in `@fyllo-agent/source-github`, the file and command tools of `@fyllo-agent/workspace-git` |
| Built-in runtime tools | The runtime (a harness's shell or editor); allowed per playbook (`builtinTools`) and guarded | none with the AI SDK runtime |

```ts
type Risk = 'read' | 'draft' | 'reversible' | 'irreversible';

/** A schema that validates (Standard Schema) and converts to JSON Schema (Standard JSON Schema). */
type ToolInput<A> = StandardSchemaV1<unknown, A> & StandardJSONSchemaV1<unknown, A>;

interface ToolDefinition<A = any> {
  name: string;
  description: string;                       // for the model
  input: ToolInput<A>;                       // Zod 4.2+, ArkType 2.1.28+, Valibot via toStandardJsonSchema(), or toolInput()
  jsonSchemaOptions?: Record<string, unknown>;   // passed to the library as `libraryOptions` when converting
  risk: Risk | ((args: A) => Risk);          // e.g. a 'kubectl' tool: get → read, rollout restart → reversible
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
  describeAction?(args: A): string;          // one line for approval cards: "Restart api-gateway on prod-3"
  idempotencyKey?(args: A, ctx: ToolContext): string;   // for safe re-execution after a crash
}

/** Core's helper for a schema without a library: a hand-written JSON Schema plus a validator. */
function toolInput<A>(spec: {
  jsonSchema: JsonSchema;                    // draft-07: what the model sends
  validate(value: unknown):
    | { value: A }
    | { issues: { message: string; path?: (string | number)[] }[] };
}): ToolInput<A>;

interface ToolContext {
  ticket: TicketInfo;
  workspace?: WorkspaceHandle;
  sources: { read(resource: string, page?: PageRequest): Promise<ReadPage> };   // 'source/<id>/<ref>', the worker's scope
  secrets: SecretResolver;                   // host-side only; never returned to the model
  redact(text: string): string;              // v0.27: the framework's redaction, for text the tool publishes
  signal: AbortSignal;
  log: Logger;
}

/** Where host tools get credentials (05, Credentials). Every value it returns is redacted from then on. */
interface SecretResolver {
  get(name: string): Promise<string>;        // throws, naming the secret, when it isn't configured
}

interface ToolResult {
  text: string;                              // the framework caps it and adds a read pointer if cut
  isError?: boolean;                         // the model sees a tool error, e.g. "file not found"
  data?: unknown;                            // kept in the tool call ledger when it is a document; not shown to the model
}
```

**Decision (v0.17): tool names** match `^[a-zA-Z0-9_-]{1,64}$`, the rule the model APIs enforce (dots are refused), and are unique across protocol, application and workspace tools. `createFramework` refuses to start otherwise. Prefix a tool with its system: `github_open_pr`, `metrics_query`.

**Decision:** tool inputs use the [Standard Schema](https://standardschema.dev) interface, not a specific library. Core copies the interfaces in as types, so it keeps no runtime dependency, and applications use any library that implements them.

**Decision (v0.16): one schema serves the model and the guard.** A tool's `input` implements both `StandardSchemaV1` (validation) and `StandardJSONSchemaV1` (conversion to JSON Schema), both from `@standard-schema/spec` 1.1, whose authors invite copying the types. There is no separate hand-written JSON Schema field, so the description the model sees and the validation that runs can't drift apart. What the framework does with it:

1. **At startup**, `createFramework` converts every tool's input once: `input['~standard'].jsonSchema.input({ target: 'draft-07', libraryOptions: jsonSchemaOptions })`. The *input* schema is the right one for the model: a field with a default is optional there, and a transform is described by what it accepts. `draft-07` is the target every implementing library supports and the dialect AI SDK's tool schemas use. A tool whose input lacks the converter, or whose conversion throws (a `Date` field, a check the library can't express), makes `createFramework` refuse to start, naming the tool and the library's message. Failing at startup beats a model guessing arguments in production.
2. **The runtime sees a `ToolBinding`**: the tool's name, description, the converted JSON Schema, and an `invoke(args, { signal })` that runs the steps below; `signal` is the turn's abort signal and becomes `ToolContext.signal`. Rewriting a schema for one provider's dialect (`additionalProperties`, `$schema`, OpenAPI subsets) is the model client adapter's job, not core's.
3. **On every call**, the runtime calls the guard first; it checks that the tool is available to this session (the playbook names it, or its workspace brings it). Then the binding awaits `input['~standard'].validate(args)`. On issues, the tool does not run; the model gets a tool error (`isError`) listing each issue's path and message, so it can correct itself. On success, the binding computes the risk from the validated value (`risk(value)`; a function that throws or returns no risk level means `irreversible`) and applies the playbook's `ActionPolicy` ([03](03-playbooks.md#actions-and-approvals)): `deny` is a tool error with the reason. **Decision (v0.18):** the policy applies after validation, not in the guard, because a tool's risk depends on its validated arguments. Then `invoke` gets the validated value, and its result is capped and redacted ([04](04-engine.md#context-management), [05](05-safety.md#credentials)).
4. **What is stored is the raw JSON arguments**, not the validated value (which may hold Dates or class instances): the guard's view, the ticket ledger, and an Approval's stored call ([03](03-playbooks.md#actions-and-approvals)), which is validated again just before the framework executes it.

Some things a schema checks can't be expressed in JSON Schema. Libraries differ: Zod and ArkType leave a custom check out of the converted schema, Valibot throws unless `jsonSchemaOptions: { errorMode: 'ignore' }`, and ArkType turns a `Date` into an empty schema. Validation still enforces all of it; the tool's `description` should tell the model about constraints the schema can't show. `toolInput()` serves applications without a schema library and Fyllo's own tool packages, which stay free of dependencies. Protocol tools keep their hand-written schemas inside core.

**Decision (v0.27): tools don't message people; what they publish is redacted.** A message to people goes through the outbox ([05](05-safety.md#communication-safety)): `maxWords`, the destination, frequency, the prefix, the cross-Source privacy rule, redaction, the duplicate rule, the message ledger and the crash-safe send. A host tool that posts a comment would skip all of it, so tools create artifacts (a branch, a pull request, a query result) and the worker talks to people with `report` and `ack`. A reply on a particular thread of the ticket (under a review comment) is a `report` feature that comes with pull request threads ([08](08-roadmap.md), M5). Text an artifact carries (a pull request's title and body) still leaves the host, and the model wrote it; tool arguments are not redacted (they are what an Approval binds), so a tool passes such text through `ctx.redact` before it sends it.

**Decision (v0.19): a tool result carries no evidence.** Evidence names belong to a playbook (`test_output`), and a generic tool (`workspace_exec`) can't know which of its results is which. Evidence comes from the worker's `report`. A report citing a tool call as evidence (`ticket/<id>/tool/<n>`, checked by the framework) is a possible later addition.

Risk levels and what the engine does with them are defined in [05](05-safety.md). Protocol tools (`report`, `ack`, `handback`, …) are built in and cannot be replaced ([04](04-engine.md)).

## Store

```ts
interface Store {
  /** Serializable unit of work. Effects enqueued inside commit with the domain changes. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Single active engine. Resolves once this owner holds the lease (standby until then). */
  acquireLease(name: string, options: { owner: string; ttlMs: number; signal?: AbortSignal }): Promise<Lease>;
  close(): Promise<void>;
}

interface Lease extends Disposable {
  /** Resolves when the lease is lost (taken over after a missed renewal). */
  readonly lost: Promise<void>;
}

interface Tx {
  triggers: Repo<Trigger>;
  threads: Repo<Thread>;
  tickets: Repo<Ticket> & { listOpen(): Promise<Ticket[]> };
  decisions: Repo<Decision> & { list(query?: DecisionQuery): Promise<Decision[]> };   // newest first
  dispositions: Repo<DispositionRecord>;   // the disposition log, keyed by Trigger id
  approvals: Repo<Approval>;
  toolCalls: Repo<ToolCall>;               // full tool call records, id '<ticketId>/<n>' (04, Observability)
  effects: EffectQueue;
  kv: KeyValue;
}
```

**Decision:** domain records are stored as JSON documents plus a few indexed columns for working sets (open tickets, pending effects, subscribed threads), as DeepSeek did. Schema migrations are part of the store package.

**Decision:** documents contain only JSON values and `Date`s. Core exports one codec (`encodeDocument` / `decodeDocument`) that tags Dates, and every store, including the in-memory one, round-trips documents through it. A store therefore fails the same way on data that isn't JSON, whichever store a test uses. A Source's `TriggerInput.data` must follow the same rule.

**Decision: the lease.** One engine is active at a time. `acquireLease` waits until the lease is free or expired, takes it, and renews it every `ttlMs / 3` (default ttl 15 s). Stores **fence** writes: once another owner has taken the lease, every write transaction of the old owner fails, so an engine that stalled (a long GC pause, a suspended VM) and wakes up cannot commit. When the lease is lost, the engine stops its Sources and its effect dispatcher, emits `health: error`, and `lost` resolves; the application should exit and let its supervisor restart it. After a crash, the next engine takes over once the old lease expires (at most one ttl). Both stores implement the lease as a row with an owner and an expiry, and fence by checking that row inside every write transaction. SQLite uses the engine's clock. Postgres uses the database server's clock (`clock_timestamp()`), so engines on different hosts agree on expiry without synchronized clocks; its transactions run SERIALIZABLE, read the lease row `FOR SHARE` (a takeover waits for in-flight writes, and a write after a takeover fails), and are retried on serialization failures and deadlocks. An advisory lock was considered and rejected: it binds the lease to one connection, so a pooled store cannot fence writes on its other connections, and a lost connection releases the lock without telling the holder.

A shared **contract test suite** in `@fyllo-agent/testing` checks every store: document round trips (including Dates), rollback, the effect queue rules ([04](04-engine.md#durability-the-effect-queue)), `listOpen`, the decision list, `kv`, and the lease with fencing.

## Observers

```ts
interface Observer {
  /** Called after commit. Must not throw into the engine; failures are logged. */
  on(event: DomainEvent): void | Promise<void>;
}

type DomainEvent =
  | { type: 'trigger.disposed'; triggerId: TriggerId; disposition: Disposition }
  | { type: 'ticket.created' | 'ticket.ended' | 'ticket.resumed'; ticket: TicketInfo }
  | { type: 'ticket.stage'; ticket: TicketInfo; from: string; to: string }
  | { type: 'approval.requested' | 'approval.decided'; approval: ApprovalInfo }
  | { type: 'usage'; ticket?: TicketId; role: 'router' | 'worker'; tokens: number; costUsd?: number }
  | { type: 'health'; component: string; status: 'ok' | 'degraded' | 'error'; detail?: string };
```

Uses: audit log, metrics, a panel, an LLM watchdog later.

## Errors

| Class | Meaning | Engine behaviour |
|---|---|---|
| `TransientError` | Network, rate limit, 5xx, timeout | Retry with backoff; health error after 3 consecutive failures |
| `Later` | Not now (Source paused, rate window). Optional `retryAfterMs` (default 30 s) | Reschedule without counting a failure |
| `PermanentError` | Invalid input, not found, forbidden | No retry; the effect is parked with its error and surfaced as Attention when it affects a Ticket |
| Any other error | Unknown | Treated as `TransientError` |

A `SendResult` with `ok: false` maps to these: `retry: true` is transient; `retry: false` or `gone: true` is permanent.
