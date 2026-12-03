import type { ChannelAddress, SourceId, TicketId } from '../domain/common.js';
import type { TriggerInput } from '../domain/trigger.js';
import type { Logger } from './logger.js';
import type { KeyValue } from './store.js';

/**
 * A system that produces events and receives replies. Subset of the design: `read`,
 * `follow`/`unfollow`, and the context's `http`, `every`, `followedThreads` and `health` come
 * in later milestones.
 */
export interface Source {
  /** Instance id, e.g. `github-main`. Trigger ids and thread refs start with `<id>:`. */
  readonly id: SourceId;
  /** Implementation, e.g. `github`. */
  readonly kind: string;

  start(ctx: SourceContext): Promise<void>;
  stop(): Promise<void>;

  /** Write side. Must be idempotent on `msg.id`: the framework may retry. */
  send(msg: OutboundMessage): Promise<SendResult>;
}

export interface SourceContext {
  /**
   * Hand an event to the framework. Idempotent by `trigger.id`. Throws `PermanentError` when
   * the id or a thread doesn't start with `<source id>:`.
   */
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  /**
   * Durable values for this Source instance, such as a polling cursor. Kept in the Store under
   * the Source's id, so they survive restarts and move with the database. Values are JSON plus
   * Dates. Each call is its own transaction.
   */
  state: KeyValue;
  log: Logger;
}

/** A message to people, sent through a Source's write side. */
export interface OutboundMessage {
  /** Stable, framework-generated. Sources must be idempotent on it. */
  id: string;
  to: ChannelAddress;
  /** Already length-limited by the framework. */
  text: string;
  ticket?: TicketId;
  format?: 'plain' | 'markdown';
}

export type SendResult =
  | { ok: true; messageId: string }
  /** `gone`: the destination can never receive it (deleted, locked). */
  | { ok: false; retry: boolean; gone?: boolean; reason: string };
