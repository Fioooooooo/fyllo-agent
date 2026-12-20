import type { ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { OutboundMessage } from '../spi/source.js';
import type { WorkspaceReleaseMode } from '../spi/workspace.js';

/**
 * A durable side effect, committed with the decision that caused it and run after commit.
 * Idempotent by `(kind, key)`. Effects with the same `orderKey` run strictly in sequence.
 */
export type Effect =
  | EffectOf<'prepare_workspace', { ticket: TicketId }>
  | EffectOf<'launch', { ticket: TicketId; assignment: string }>
  | EffectOf<
      'deliver_input',
      { ticket: TicketId; assignment: string; input: string; mode: 'steer' | 'queue' }
    >
  | EffectOf<'send_message', { message: OutboundMessage; redactions?: number }>
  | EffectOf<'close_session', { ticket: TicketId; session: string; interrupt?: true }>
  | EffectOf<'release_workspace', { ticket: TicketId; kind: string; mode: WorkspaceReleaseMode }>
  | EffectOf<
      'router_relay',
      { thread: ThreadRef; delivery?: { trigger: TriggerId; attempt: number } }
    >;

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
 * The `orderKey` of a worker session's effects (`prepare_workspace`, `launch`, `deliver_input`,
 * `close_session`, `release_workspace`): they run strictly in order, so the workspace is ready
 * before the worker starts and an Input never reaches a worker before its assignment card.
 * An interrupt that unblocks a stalled turn's workspace release bypasses that queue.
 */
export function sessionOrderKey(ticket: TicketId): string {
  return `${ticket}:session`;
}

/** The Ticket an effect works for, if any. */
export function ticketOfEffect(effect: Effect): TicketId | undefined {
  switch (effect.kind) {
    case 'prepare_workspace':
    case 'launch':
    case 'deliver_input':
    case 'close_session':
    case 'release_workspace':
      return effect.payload.ticket;
    case 'send_message':
      return effect.payload.message.ticket;
    case 'router_relay':
      return undefined;
  }
}
