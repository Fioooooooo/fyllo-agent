import type { Disposable } from '../domain/common.js';
import type { EvidenceInput } from '../domain/ticket.js';
import type { WorkspaceHandle } from './workspace.js';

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
  /**
   * The stable system prompt sections, assembled by the framework, stablest first (design 04,
   * "Prompt assembly"). Send them in this order so prompt caching works.
   */
  system: PromptSection[];
  /**
   * The volatile sections (current stage, policy facts), rendered from the current state. Call
   * it before every model request and place the result after `system`, or deliver it as a
   * mid-conversation system message where the model supports that. A runtime that cannot hook
   * each request calls it at least at the start of every turn.
   */
  context(): Promise<PromptSection[]>;
  /** Host-side tools; `invoke` runs in the framework process. */
  tools: ToolBinding[];
  /** Subset of `capabilities.builtinTools` enabled for this session. */
  builtinTools: string[];
  /** The ticket's workspace: where built-in tools work (`cwd`) and their environment (`env`). */
  workspace?: WorkspaceHandle;
  /** Must be called before every tool call, built-in or host-side. */
  guard: ToolGuard;
}

/** One section of a system prompt: Markdown that starts with its own heading. */
export interface PromptSection {
  /** `base`, `team`, `playbook` in `system`; `stage`, `policy` from `context()`. */
  name: string;
  text: string;
}

/** Joins sections into one prompt text, for runtimes that take a single string. */
export function renderSections(sections: PromptSection[]): string {
  return sections.map((s) => s.text.trim()).join('\n\n');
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
  /**
   * Runs in the framework process and validates `args` itself. Call it after the guard allows
   * the call. Pass the turn's abort signal, so the tool stops when the turn is interrupted.
   * Invalid arguments and refusals come back as a result with `isError`, not as an exception.
   */
  invoke(args: unknown, options?: ToolCallOptions): Promise<ToolResult>;
}

export interface ToolCallOptions {
  /** Aborts when the turn is interrupted or the session closes. */
  signal?: AbortSignal;
}

export interface ToolResult {
  /** For the model. */
  text: string;
  /** The model sees the result as a tool error, e.g. invalid arguments or "file not found". */
  isError?: boolean;
  data?: unknown;
  evidence?: EvidenceInput[];
}
