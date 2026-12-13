import type { EffectFailure } from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';

/**
 * Records a failed effect on its Ticket (design 04, "Durability"). A newer failure of the
 * same effect replaces the older record. Ended Tickets are left alone.
 */
export function effectFailed(b: TransitionBuilder, cmd: CommandOf<'EffectFailed'>): void {
  const ticket = b.ticket(cmd.ticket);
  if (!ticket) {
    b.reply = { type: 'ignored', reason: 'no such ticket' };
    return;
  }
  // A parked message stays in the ledger as failed, even when the ticket has ended.
  if (cmd.permanent && cmd.effect.kind === 'send_message') {
    const message = ticket.messages.find((m) => m.id === cmd.effect.key);
    if (message?.status === 'queued') message.status = 'failed';
  }
  if (ticket.status !== 'open') {
    b.reply = { type: 'ignored', reason: 'the ticket has ended' };
    return;
  }
  const failure: EffectFailure = {
    kind: cmd.effect.kind,
    key: cmd.effect.key,
    error: cmd.error,
    permanent: cmd.permanent,
    at: b.env.now,
  };
  ticket.effectFailures = [
    ...ticket.effectFailures.filter((f) => f.kind !== failure.kind || f.key !== failure.key),
    failure,
  ];
}

/** The effect succeeded after all: its failure is no longer Attention. */
export function effectRecovered(b: TransitionBuilder, cmd: CommandOf<'EffectRecovered'>): void {
  const failure = b
    .ticket(cmd.ticket)
    ?.effectFailures.find(
      (f) => f.kind === cmd.effect.kind && f.key === cmd.effect.key && !f.resolvedAt,
    );
  if (!failure) {
    b.reply = { type: 'ignored', reason: 'no unresolved failure for this effect' };
    return;
  }
  failure.resolvedAt = b.env.now;
}
