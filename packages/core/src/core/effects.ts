import type { ThreadRef, TicketId } from '../domain/common.js';
import type { OutboundMessage } from '../spi/source.js';

/**
 * A durable side effect, committed with the decision that caused it and run after commit.
 * Idempotent by `(kind, key)`. Effects with the same `orderKey` run strictly in sequence.
 */
export type Effect =
  | EffectOf<'launch', { ticket: TicketId; assignment: string }>
  | EffectOf<
      'deliver_input',
      { ticket: TicketId; assignment: string; input: string; mode: 'steer' | 'queue' }
    >
  | EffectOf<'send_message', { message: OutboundMessage }>
  | EffectOf<'close_session', { ticket: TicketId; session: string }>
  | EffectOf<'router_relay', { thread: ThreadRef }>;

export type EffectKind = Effect['kind'];

interface EffectOf<K extends string, P> {
  kind: K;
  key: string;
  orderKey?: string;
  payload: P;
}
