import type { Actor, ChannelAddress, SourceId, ThreadRef, TicketId, TriggerId } from './common.js';

/** What a Source hands to the framework through `SourceContext.receive`. */
export interface TriggerInput {
  /** Stable across redelivery and refetching. Must start with `<source id>:`. */
  id: TriggerId;
  /** Source-defined: `issue.opened`, `alert.firing`, `message`. */
  kind: string;
  /** The Threads this Trigger belongs to. The first one is primary. */
  threads: ThreadRef[];
  /** Other Threads this event references for context, not delivery. */
  links?: ThreadRef[];
  actor: Actor;
  /** Did the event address the agent? */
  addressed: 'mention' | 'direct' | null;
  /**
   * One line: what the Trigger is about, such as the issue's or the alert's title, when that isn't
   * the first line of `text`. A Ticket created from the Trigger takes it as its title (and short
   * name); without it, the first line of `text`.
   */
  title?: string;
  /** Human-readable body. */
  text: string;
  at: Date;
  /** Where replies about this Trigger go. */
  replyTo: ChannelAddress[];
  /** Structured, routing-relevant facts (labels, severity, service) for playbook `match`. */
  data?: Record<string, unknown>;
}

/** One immutable event, as stored. */
export interface Trigger extends TriggerInput {
  source: SourceId;
  receivedAt: Date;
}

/**
 * A Ticket following a Thread. `owner`: a human Trigger there belongs to the Ticket.
 * `context`: Triggers are delivered, but still go through the Gate.
 */
export interface Subscription {
  ticket: TicketId;
  kind: 'owner' | 'context';
}

/** Triggers in time order that belong together, as the Source defines. */
export interface Thread {
  id: ThreadRef;
  triggers: TriggerId[];
  subscriptions: Subscription[];
  /** Candidate Triggers waiting for the next routing decision on this Thread. */
  batch: TriggerId[];
}
