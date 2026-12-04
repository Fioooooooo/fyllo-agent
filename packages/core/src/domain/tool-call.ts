import type { Risk } from './actions.js';
import type { TicketId } from './common.js';

/**
 * What became of a host tool call (design 04, "Observability"). `ok`: it ran; `error`: it ran
 * and its result had `isError`; `failed`: the tool or its validation threw; `invalid`: the
 * arguments had validation issues; `denied`: the playbook's action policy refused it;
 * `unavailable`: the guard refused it (the tool isn't offered); `interrupted`: it was still
 * running when the host stopped, so it may or may not have taken effect.
 */
export type ToolCallOutcome =
  | 'running'
  | 'ok'
  | 'error'
  | 'failed'
  | 'invalid'
  | 'denied'
  | 'unavailable'
  | 'interrupted';

/** One host tool call in the Ticket's ledger. Its `outcome` is authoritative. */
export interface ToolCallEntry {
  /** From 1, per ticket. */
  n: number;
  tool: string;
  /** Set once the validated arguments were classified. */
  risk?: Risk;
  outcome: ToolCallOutcome;
  /** When the call started. */
  at: Date;
  durationMs?: number;
  /** The full length of the result text, which may be longer than what was stored. */
  chars?: number;
}

/** The full record of a host tool call, in the Store's `toolCalls`. Read as `ticket/<id>/tool/<n>`. */
export interface ToolCall {
  /** `<ticketId>/<n>`. */
  id: string;
  ticket: TicketId;
  n: number;
  tool: string;
  /** The raw JSON arguments the model sent, not the validated value. */
  args: unknown;
  /** Validation issues, for an `invalid` call. */
  issues?: { message: string; path?: string }[];
  /**
   * The result text, the error, or the refusal, as the tool or the framework wrote it (before
   * the cap for the model). Cut at `TOOL_TEXT_STORED_MAX` characters.
   */
  text?: string;
  /** `ToolResult.data`, when it is a document. */
  data?: unknown;
}

/** Tool result text the model gets inline; the rest is behind a `read` pointer. */
export const TOOL_TEXT_INLINE_MAX = 4000;
/** Tool result text kept in the ledger. */
export const TOOL_TEXT_STORED_MAX = 1_000_000;

export function toolCallId(ticket: TicketId, n: number): string {
  return `${ticket}/${n}`;
}
