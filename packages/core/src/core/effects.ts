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
  /** Not due before this time (e.g. a relaunch after backoff). Default: due at enqueue. */
  notBefore?: Date;
  payload: P;
}

/**
 * The `orderKey` of a worker session's effects (`launch`, `deliver_input`, `close_session`):
 * they run strictly in order, so an Input never reaches a worker before its assignment card.
 */
export function sessionOrderKey(ticket: TicketId): string {
  return `${ticket}:session`;
}

/** The Ticket an effect works for, if any. */
export function ticketOfEffect(effect: Effect): TicketId | undefined {
  switch (effect.kind) {
    case 'launch':
    case 'deliver_input':
    case 'close_session':
      return effect.payload.ticket;
    case 'send_message':
      return effect.payload.message.ticket;
    case 'router_relay':
      return undefined;
  }
}
