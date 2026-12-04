import type { Risk } from './actions.js';
import type { ThreadRef, TicketId, TriggerId } from './common.js';
import type { Admission } from './gate.js';
import type { DecisionKind, TicketInfo } from './ticket.js';
import type { ToolCallOutcome } from './tool-call.js';

/** What happened to one Trigger. Answers "why didn't the agent react?". */
export interface Disposition {
  /** Tickets the Trigger was delivered to as an Input. */
  deliveredTo: TicketId[];
  /** Set when a Ticket owns the Trigger (a human Trigger on an `owner` Thread). It went no further. */
  ownedBy?: TicketId;
  /**
   * Tickets whose workers handed the Trigger back as not their work, in order. A Trigger handed
   * back by its owner passes to the next owner, or goes through the Gate and Match.
   */
  handedBackBy?: TicketId[];
  /** Set when the Trigger went through the Gate. */
  admission?: Admission;
  /** Set when the Trigger ended with a Decision. */
  decision?: { kind: DecisionKind; reason: string; playbook?: string; ticket?: TicketId };
  /** Set when the Trigger waits in its Thread's batch for the router. */
  routing?: { thread: ThreadRef; candidates: string[] };
}

/**
 * The stored disposition log entry for one Trigger (design 04, "Observability"), keyed by the
 * Trigger id. Later steps (a router decision) update it.
 */
export interface DispositionRecord extends Disposition {
  id: TriggerId;
  /** When the Trigger was received. */
  at: Date;
}

/** Emitted after commit and given to Observers. M0 subset of the design's events. */
export type DomainEvent =
  | { type: 'trigger.disposed'; trigger: TriggerId; disposition: Disposition }
  | { type: 'ticket.created' | 'ticket.ended'; ticket: TicketInfo }
  | { type: 'ticket.stage'; ticket: TicketInfo; from: string; to: string }
  /** A host tool call ended, or was found `interrupted` on recovery. Read it as `ticket/<id>/tool/<n>`. */
  | {
      type: 'tool.called';
      ticket: TicketId;
      n: number;
      tool: string;
      risk?: Risk;
      outcome: ToolCallOutcome;
      durationMs?: number;
    }
  /** A part of the framework changed health, e.g. `effect:send_message` after failures. */
  | { type: 'health'; component: string; status: 'ok' | 'degraded' | 'error'; detail?: string };
