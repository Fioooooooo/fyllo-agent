import type { Disposable } from '../domain/common.js';
import type { EvidenceInput } from '../domain/ticket.js';

/**
 * Runs agent sessions. M0 subset of the design: the framework calls `openSession`, `send` and
 * `close`, and turns `onEvent` events into engine commands.
 */
export interface AgentRuntime {
  readonly capabilities: RuntimeCapabilities;

  /** Create or reattach. Idempotent on `spec.key`. */
  openSession(spec: SessionSpec): Promise<SessionHandle>;

  /**
   * Deliver a message. Idempotent on `msg.id`. `steer`: into the running turn if possible;
   * `queue`: next turn. Falls back to `queue` without the `steer` capability. A message to an
   * idle session starts a turn.
   */
  send(session: SessionHandle, msg: AgentMessage, mode: 'steer' | 'queue'): Promise<void>;

  /** Stop the current turn. */
  interrupt(session: SessionHandle): Promise<void>;

  close(session: SessionHandle): Promise<void>;

  /** Runtime events. The framework converts them into engine commands. */
  onEvent(handler: (e: RuntimeEvent) => void): Disposable;
}

export interface RuntimeCapabilities {
  /** Inject into a running turn. */
  steer: boolean;
  /** Sessions survive process restarts. */
  resume: boolean;
  /** Tools the harness itself provides, e.g. `['shell', 'read', 'edit']`. */
  builtinTools: string[];
  subagents: boolean;
  /** Reports tokens and cost. */
  usage: boolean;
  /** Can report when a delivered message entered the model's context. */
  inputConsumed: boolean;
}

export interface ModelRef {
  /** A key the runtime knows, e.g. a provider name in `aiSdkClient({ providers })`. */
  provider: string;
  id: string;
  effort?: string;
}

export interface SessionSpec {
  /** `worker:<ticketId>` (later also `router:<n>`). */
  key: string;
  role: 'router' | 'worker';
  /** Omitted: the runtime's default model. */
  model?: ModelRef;
  /** The system prompt, assembled by the framework. */
  system: string;
  /** Host-side tools; `invoke` runs in the framework process. */
  tools: ToolBinding[];
  /** Subset of `capabilities.builtinTools` enabled for this session. */
  builtinTools: string[];
  /** Must be called before every tool call, built-in or host-side. */
  guard: ToolGuard;
}

export interface SessionHandle {
  key: string;
}

export interface AgentMessage {
  id: string;
  text: string;
}

export type RuntimeEvent =
  | { type: 'turn.started'; session: string }
  | { type: 'input.consumed'; session: string; messageId: string }
  | { type: 'turn.ended'; session: string; lastText?: string }
  | { type: 'tool.called'; session: string; tool: string; ok: boolean }
  | {
      type: 'usage';
      session: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      costUsd?: number;
    }
  /**
   * The current turn failed and is over: no `turn.ended` follows. `transient` errors (rate
   * limit, timeout, 5xx) get a new Assignment after a backoff; others fail the ticket.
   */
  | { type: 'error'; session: string; transient: boolean; message: string };

export type ToolGuard = (call: {
  session: string;
  tool: string;
  args: unknown;
}) => Promise<{ allow: true } | { allow: false; reason: string }>;

export type JsonSchema = Record<string, unknown>;

/** A tool as a session sees it: what the model is told, and how the framework runs it. */
export interface ToolBinding {
  name: string;
  /** For the model. */
  description: string;
  /** JSON Schema of the arguments, for the model. */
  inputSchema: JsonSchema;
  /** Runs in the framework process. Validates `args` itself. */
  invoke(args: unknown): Promise<ToolResult>;
}

export interface ToolResult {
  /** For the model. */
  text: string;
  data?: unknown;
  evidence?: EvidenceInput[];
}
