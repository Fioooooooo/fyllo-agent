import type { JsonSchema, ModelRef, PromptSection } from './runtime.js';

/**
 * One model step: the interface between Fyllo's loop helper (`loopRuntime`) and an LLM API
 * (design 02, "Model clients and the loop helper"). A client never runs tools and never
 * loops; the loop helper does, so the guard, steering and budgets run between steps.
 */
export interface ModelClient {
  /**
   * Throws `TransientError` for failures worth retrying in a fresh session (rate limit,
   * timeout, 5xx, network), `PermanentError` for the rest (bad request, auth, unknown model).
   * Unclassified errors count as transient. Rejects when `signal` aborts.
   */
  complete(request: ModelRequest): Promise<ModelResponse>;
}

export interface ModelRequest {
  model: ModelRef;
  /** Stable sections, stablest first. A client may mark the end of these for prompt caching. */
  system: PromptSection[];
  /**
   * Volatile sections (current stage, policy), rendered for this request. Place them after
   * `system`, or as a system message at the end of the conversation where the API allows it.
   */
  context: PromptSection[];
  messages: ModelMessage[];
  tools: ModelToolSchema[];
  signal: AbortSignal;
}

export interface ModelResponse {
  text?: string;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  /**
   * `stop`: done; `tool_calls`: run them and call again; `length`: output cut at the token
   * limit; `error`: the API reported a failed generation (treated as a transient error).
   */
  finish: 'stop' | 'tool_calls' | 'length' | 'error';
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  costUsd?: number;
}

/** A conversation as Fyllo keeps it, independent of any provider's format. */
export type ModelMessage =
  /** A message delivered to the session: the assignment card, an Input. */
  | { role: 'user'; text: string }
  | { role: 'assistant'; text?: string; toolCalls: ModelToolCall[] }
  /** The result of one tool call, in the order of the calls. */
  | { role: 'tool'; toolCallId: string; toolName: string; text: string; isError?: true };

export interface ModelToolCall {
  /** Unique within the conversation; the client keeps the provider's id when it has one. */
  id: string;
  name: string;
  args: unknown;
}

export interface ModelToolSchema {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}
