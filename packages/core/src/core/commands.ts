import type { SourceId, TicketId } from '../domain/common.js';
import type { ReportInput } from '../domain/ticket.js';
import type { TriggerInput } from '../domain/trigger.js';

/** Everything that can change the engine's state. Processed one at a time. */
export type Command =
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
  | { type: 'WorkerReported'; ticket: TicketId; report: ReportInput };

export type CommandType = Command['type'];
