# 02 SPI: the interfaces applications implement

This document defines the contracts between the framework and the application. It builds on [01 Domain model](01-domain-model.md). The code is TypeScript and **illustrative**: names and shapes are proposals to refine while building the first scenario.

## Packages

```
@fyllo-agent/core              engine, domain model, protocol tools, playbook validation, scheduler, effects
@fyllo-agent/testing           in-memory store, fake runtime, scripted sources, scenario harness
@fyllo-agent/store-postgres    Store on Postgres (production)
@fyllo-agent/store-sqlite      Store on node:sqlite (local, single machine)
@fyllo-agent/runtime-ai-sdk    ModelClient on AI SDK (Claude, OpenAI, DeepSeek, OpenAI-compatible gateways)
@fyllo-agent/source-github     GitHub App: webhooks + reconcile polling
@fyllo-agent/source-alertmanager  Alert webhook receiver
@fyllo-agent/source-chat-*     Slack / Feishu / DingTalk adapters
@fyllo-agent/workspace-git     git worktree per ticket (+ optional docker compose)
@fyllo-agent/panel             minimal web panel (optional)
```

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
  playbooks: [bugfix, incident],
  roles: {
    router: { model: { provider: 'gateway', id: '…' } },   // provider = a key in aiSdkClient's providers
    worker: { model: { provider: 'gateway', id: '…' } },
  },
  scheduler: { slots: 4, reserved: { urgent: 1, human: 1 } },
  observers: [auditLog(), metrics()],
});

await fyllo.start();  // takes the engine lease, starts sources, recovers state
// …
await fyllo.stop();   // stops sources, lets turns finish (bounded), releases the lease
```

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
  read?(ref: ResourceRef, page: PageRequest): Promise<ResourcePage>;

  /** Optional: start or stop watching a thread that normal intake would not cover. */
  follow?(thread: ThreadRef): Promise<void>;
  unfollow?(thread: ThreadRef): Promise<void>;
}

interface SourceContext {
  /** Hand an event to the framework. Idempotent by trigger.id. */
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  /** Persistent key-value state for this Source instance (cursors, etags). */
  state: KeyValue;
  /** Register HTTP routes (webhooks, interactive callbacks). */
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
  text: string;                       // human-readable body (may be long; the framework caps it in cards)
  at: Date;
  replyTo: ChannelAddress[];
  data?: Record<string, unknown>;     // structured payload for playbook match/correlate (labels, severity, service…)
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

**Rules for Source implementers**

1. Give every event a stable id that survives refetching (webhook redelivery and polling must produce the same id).
2. Drop events authored by the agent's own identity.
3. Never decide authority. Report the actor faithfully and let the Gate decide.
4. Put routing-relevant facts in `data` (labels, severity, service) so playbooks can match without an LLM.
5. Webhooks give freshness; a reconcile poll gives completeness. Use both when the system allows.
6. Raise `TransientError` for retryable failures and `PermanentError` for invalid input. Return `gone: true` when a destination is deleted or locked.

## Gate

```ts
interface Gate {
  admit(trigger: Trigger, ctx: GateContext): Admission;
}

interface GateContext {
  threadHasLiveTicket: boolean;
  sourceConfig: unknown;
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

The Gate is pure and synchronous. It cannot call an LLM or the network.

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
  model: { provider: string; id: string; effort?: string };
  system: PromptSection[];             // assembled by the framework (see 04)
  tools: ToolBinding[];                // host-side tools; invoke() runs in the framework process
  builtinTools: string[];              // subset of capabilities.builtinTools enabled for this session
  workspace?: WorkspaceHandle;         // cwd, env for builtin tools
  guard: ToolGuard;                    // MUST be called before every tool call, builtin or host-side
}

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
  /** One model step. Never runs tools and never loops. */
  complete(req: {
    model: { provider: string; id: string; effort?: string };
    system: string;
    messages: FylloMessage[];          // Fyllo's message type, incl. tool calls and tool results
    tools: FylloToolSchema[];          // name, description, JSON schema
    signal: AbortSignal;               // interrupt
  }): Promise<{
    text?: string;
    toolCalls: { id: string; name: string; args: unknown }[];
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
    finish: 'stop' | 'tool_calls' | 'length' | 'error';
  }>;
}

function loopRuntime(client: ModelClient, options: LoopOptions): AgentRuntime;
```

**Decision:** v1 ships one model client, `@fyllo-agent/runtime-ai-sdk`, built on [AI SDK](https://ai-sdk.dev). AI SDK handles provider differences, streaming, tool-call parsing and retries; Fyllo keeps the loop. Rules for the adapter:

- **One step per call.** The adapter makes one AI SDK call per `complete()` and passes tools without `execute`, so AI SDK returns tool calls instead of running them. AI SDK's own multi-step loop is not used, because the guard, steering, `input.consumed` and budget checks must run between steps.
- **AI SDK types stay inside the adapter.** Core and the SPI use only Fyllo's types; the adapter translates. Replacing AI SDK, or adding a plain `fetch` client for an internal gateway, then touches one package.
- **`ai` is a peer dependency;** provider packages (`@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`, …) are installed by the application and passed to `aiSdkClient({ providers })`.
- **Contract tests.** `@fyllo-agent/testing` provides a `ModelClient` contract suite (tool calls round-trip, usage reported, abort works, errors classified as transient or not). Every model client must pass it; run it again on each AI SDK upgrade.

## Workspace

```ts
interface WorkspaceProvider {
  readonly kind: string;                                    // 'git', 'git+compose', 'observability'
  prepare(ticket: TicketInfo, signal: AbortSignal): Promise<WorkspaceHandle>;   // idempotent per ticket
  release(ticket: TicketInfo, mode: 'keep' | 'destroy'): Promise<void>;
}

interface WorkspaceHandle {
  id: string;
  cwd?: string;                        // for builtin file/shell tools
  env: Record<string, string>;         // non-secret variables only
  describe: string;                    // shown to the worker: what is here, how to run the app/tests
  hostTools?: string[];                // tools this workspace makes available (e.g. 'run_app')
}
```

A workspace defines what the worker can touch without asking. It never contains production credentials ([05](05-safety.md)).

## Tools

Tools run **host-side** in the framework process, not in the model's sandbox. Credentials therefore stay out of the model's context.

```ts
type Risk = 'read' | 'draft' | 'reversible' | 'irreversible';

interface ToolDefinition<A = any> {
  name: string;
  description: string;                       // for the model
  input: StandardSchemaV1<unknown, A>;       // validated before invoke (Zod, Valibot, ArkType, …)
  inputJsonSchema?: JsonSchema;              // sent to the model; derived from `input` when the library can
  risk: Risk | ((args: A) => Risk);          // e.g. a 'kubectl' tool: get → read, rollout restart → reversible
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
  describeAction?(args: A): string;          // one line for approval cards: "Restart api-gateway on prod-3"
  idempotencyKey?(args: A, ctx: ToolContext): string;   // for safe re-execution after a crash
}

interface ToolContext {
  ticket: TicketInfo;
  workspace?: WorkspaceHandle;
  sources: { read(ref: ResourceRef, page?: PageRequest): Promise<ResourcePage> };
  secrets: SecretResolver;                   // host-side only; never returned to the model
  signal: AbortSignal;
  log: Logger;
}

interface ToolResult {
  text: string;                              // the framework caps it and adds a read pointer if cut
  data?: unknown;
  evidence?: { name: string; kind: 'text' | 'log' | 'url' | 'file'; value: string }[];
}
```

**Decision:** tool inputs use the [Standard Schema](https://standardschema.dev) interface, not a specific library. Core copies the `StandardSchemaV1` interface in as a type, so it keeps no runtime dependency, and applications use any library that implements it (Zod, Valibot, ArkType). **Open (M1):** how to get the JSON Schema the model needs: from the library's Standard JSON Schema support where it exists, otherwise from `inputJsonSchema`.

Risk levels and what the engine does with them are defined in [05](05-safety.md). Protocol tools (`report`, `ack`, `handback`, …) are built in and cannot be replaced ([04](04-engine.md)).

## Store

```ts
interface Store {
  /** Serializable unit of work. Effects enqueued inside commit with the domain changes. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Single active engine: a lease (e.g. Postgres advisory lock). */
  acquireLease(name: string): Promise<Disposable>;
  close(): Promise<void>;
}

interface Tx {
  triggers: Repo<Trigger>;
  threads: Repo<Thread>;
  tickets: Repo<Ticket>;
  decisions: Repo<Decision>;
  approvals: Repo<Approval>;
  effects: EffectQueue;
  kv: KeyValue;
}
```

**Decision:** domain records are stored as JSON documents plus a few indexed columns for working sets (open tickets, pending effects, subscribed threads), as DeepSeek did. Schema migrations are part of the store package.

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

Uses: audit log, metrics, the panel, an LLM watchdog later.

## Errors

| Class | Meaning | Engine behaviour |
|---|---|---|
| `TransientError` | Network, rate limit, 5xx, timeout | Retry with backoff; health error after 3 consecutive failures |
| `Later` | Not now (Source paused, rate window) | Reschedule without counting a failure |
| `PermanentError` | Invalid input, not found, forbidden | No retry; recorded on the effect and surfaced as Attention when it affects a Ticket |
