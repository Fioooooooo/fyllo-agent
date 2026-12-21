# AgentRuntime and ModelClient

[Core reference](../core.md) · `@fyllo-agent/core/spi`

`loopRuntime(client, options)` takes `LoopOptions` and returns a `LoopRuntime`. Import these and `ModelRef` from `@fyllo-agent/core`. In the SPI, `ToolBinding` describes a tool with a `JsonSchema` and receives `ToolCallOptions` on invocation. `ModelUsage` describes the response token counts and cost. `Disposable` comes from `@fyllo-agent/core`.

## `AgentRuntime`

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
  key: string;                 // 'worker:<ticketId>' or 'router:<id>'
  role: 'router' | 'worker';
  model?: ModelRef;            // { provider, id, effort? }; omitted → the runtime's default
  system: PromptSection[];     // stable sections, in order: { name, text }
  context(): Promise<PromptSection[]>;   // volatile sections: call before every model request
  tools: ToolBinding[];        // { name, description, inputSchema, invoke(args, { signal }) → ToolResult }
  workspace?: WorkspaceHandle; // when the Ticket has a Workspace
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

A runtime must: start a turn when a message arrives at an idle session; send `system` in order and the result of `context()` after it on every model request (or as a mid-conversation system message, where the model supports that; at least once per turn if the runtime can't hook each request), joining sections with `renderSections(sections)` when the model takes one string; call `guard` before every tool call; emit `turn.started` and `turn.ended` for each turn; and, if `capabilities.inputConsumed` is true, emit `input.consumed` with the message id (otherwise every delivered message counts as consumed at turn end). When a turn fails, emit `error` instead of `turn.ended`, with `transient: true` for rate limits, timeouts and 5xx: the engine retries a Worker in a fresh session (it closes the old one and opens the key again), so `openSession` after `close` must start a new session.

You rarely implement `AgentRuntime` yourself: `loopRuntime` builds one from a `ModelClient`.

## `ModelClient` and `loopRuntime(client, options?)`

A `ModelClient` makes **one** model request. It never runs tools and never loops. `loopRuntime` turns it into an `AgentRuntime` and does everything between requests: the guard, tool calls, steering, events and limits. Use a packaged client ([`@fyllo-agent/runtime-ai-sdk`](../runtime-ai-sdk.md)) or write one for your model API.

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
5. Pass `modelClientContract` from `@fyllo-agent/testing/contract` (see the [testing reference](../testing.md#modelclientcontractname-create)).

What `loopRuntime` does in a turn:

- It calls `spec.context()`, sends one request, and runs the tool calls in order. Each call goes through `spec.guard` first. A refused call, an unknown tool or a tool that throws becomes a tool result with `isError`, so the model can react. It repeats until a response has no tool calls, then emits `turn.ended` with the last text.
- Messages sent with `mode: 'steer'` during a turn join the conversation before the next request; `'queue'` messages start the next turn. `input.consumed` is emitted when a message joins the conversation. Sends are idempotent on the message id.
- `usage` is emitted after every request. A turn that needs another request after `maxSteps` requests fails with a permanent `error`.
- A `PermanentError` from the client fails the turn permanently; any other error, or `finish: 'error'`, fails it transiently. After a failure the session takes no more messages. Only a retry opens a fresh session. `interrupt()` aborts the current request and ends the turn with `turn.ended`.
- The model is `SessionSpec.model` (from `roles.worker.model` in `createFramework`), else `options.model`. With neither, `openSession` throws `PermanentError`.
- Conversations are kept in memory (`capabilities.resume` is `false`). After a restart, the framework starts a fresh session with a recovery note.
