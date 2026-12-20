import type { Risk } from '../domain/actions.js';
import type { SourceId, ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { ReportInput } from '../domain/ticket.js';
import type { ToolCall, ToolCallOutcome } from '../domain/tool-call.js';
import type { TriggerInput } from '../domain/trigger.js';
import type { WorkspaceReleaseMode } from '../spi/workspace.js';

/** Everything that can change the engine's state. Processed one at a time. */
export type Command =
  | { type: 'TurnStalled'; ticket: TicketId }
  | ({ type: 'RouterDecided'; trigger: TriggerId; reason: string } & (
      | { kind: 'accept'; playbook: string; title?: string; note?: string }
      | { kind: 'ignore' }
    ))
  | { type: 'RouterFinished'; trigger: TriggerId; reason: string }
  | { type: 'RouterDelivered'; trigger: TriggerId; attempt: number }
  /** A Source handed over an event. */
  | { type: 'Receive'; source: SourceId; trigger: TriggerInput }
  /** The launch effect opened the worker session and sent the assignment card. */
  | { type: 'AssignmentStarted'; ticket: TicketId; assignment: string }
  /** The runtime started a turn in the ticket's worker session. */
  | { type: 'TurnStarted'; ticket: TicketId }
  /**
   * The turn ended. `consumeDelivered`: the runtime can't report `input.consumed`, so every
   * Input delivered so far counts as consumed.
   */
  | { type: 'TurnEnded'; ticket: TicketId; lastText?: string; consumeDelivered: boolean }
  /** The runtime reported that a delivered Input entered the model's context. */
  | { type: 'InputConsumed'; ticket: TicketId; input: string }
  /** The worker called the `report` protocol tool. */
  | { type: 'WorkerReported'; ticket: TicketId; report: ReportInput }
  /** The worker called the `handback` protocol tool: the Trigger is not this ticket's work. */
  | { type: 'HandedBack'; ticket: TicketId; trigger: TriggerId; reason: string }
  | { type: 'ThreadFollowed'; ticket: TicketId; thread: ThreadRef }
  | { type: 'ThreadUnfollowed'; ticket: TicketId; thread: ThreadRef }
  /** The worker called the `ack` protocol tool. */
  | { type: 'WorkerAcked'; ticket: TicketId; trigger: TriggerId; text: string }
  /** An effect of the ticket was parked (`permanent`) or failed 3 times in a row. */
  | {
      type: 'EffectFailed';
      ticket: TicketId;
      effect: { kind: string; key: string };
      error: string;
      permanent: boolean;
    }
  /** The runtime reported an error in the ticket's session; the turn is over. */
  | { type: 'RuntimeError'; ticket: TicketId; transient: boolean; message: string }
  /** On start: the host stopped while the ticket's worker ran (design 04, "Recovery"). */
  | { type: 'Recover'; ticket: TicketId }
  /** The Source accepted a message of the ticket (`OutboundMessage.id`). */
  | { type: 'MessageSent'; ticket: TicketId; message: string; sourceMessageId: string }
  /**
   * A host tool call starts: number it and record its raw arguments, and its risk once the
   * arguments were classified. Sent right before the tool runs (or before a refusal is recorded).
   */
  | { type: 'ToolCallStarted'; ticket: TicketId; tool: string; args: unknown; risk?: Risk }
  /** The host tool call `n` is over. The core cuts `text` for storage and records the length. */
  | {
      type: 'ToolCallEnded';
      ticket: TicketId;
      n: number;
      outcome: Exclude<ToolCallOutcome, 'running' | 'interrupted'>;
      risk?: Risk;
      args: unknown;
      issues?: ToolCall['issues'];
      text?: string;
      data?: unknown;
    }
  /** The ticket's workspace is prepared (by `prepare_workspace`, or again before a launch). */
  | { type: 'WorkspacePrepared'; ticket: TicketId; id: string; cwd?: string }
  /** The ticket's workspace was released after the ticket ended. */
  | { type: 'WorkspaceReleased'; ticket: TicketId; mode: WorkspaceReleaseMode }
  /** An effect recorded by `EffectFailed` has since succeeded. */
  | { type: 'EffectRecovered'; ticket: TicketId; effect: { kind: string; key: string } };

export type CommandType = Command['type'];

/** The command of type `T`. Internal: not exported from the package. */
export type CommandOf<T extends CommandType> = Extract<Command, { type: T }>;
