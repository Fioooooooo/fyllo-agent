import type { ThreadRef } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';

/** Thread history isn't a grant: only the origin and this Ticket's own Inputs count. */
export function* subscriptionTriggers(ticket: Ticket) {
  yield ticket.origin;
  for (const input of ticket.inputs) {
    if (input.trigger) yield input.trigger;
  }
}

function linked(b: TransitionBuilder, ticket: Ticket, ref: ThreadRef): boolean {
  if (!ref.startsWith(`${ticket.mandate.source}:`)) return false;
  for (const id of subscriptionTriggers(ticket)) {
    const trigger = b.state.triggers.get(id);
    if (trigger?.source === ticket.mandate.source && trigger.links?.includes(ref)) return true;
  }
  return false;
}

/** A worker may change context subscriptions only. Update both documents together. */
export function changeSubscription(
  b: TransitionBuilder,
  cmd: CommandOf<'ThreadFollowed' | 'ThreadUnfollowed'>,
): void {
  const ticket = b.ticket(cmd.ticket);
  if (ticket?.status !== 'open') {
    b.reply = { type: 'subscription', ok: false, reason: 'this ticket is not open' };
    return;
  }

  const ref = cmd.thread;
  const current = ticket.threads.find((t) => t.thread === ref);
  if (current?.kind === 'owner') {
    b.reply = { type: 'subscription', ok: false, reason: 'cannot change an owner subscription' };
    return;
  }

  if (cmd.type === 'ThreadFollowed' && !current) {
    if (!linked(b, ticket, ref)) {
      b.reply = { type: 'subscription', ok: false, reason: 'not a linked Thread' };
      return;
    }
    ticket.threads.push({ thread: ref, kind: 'context' });
    b.thread(ref).subscriptions.push({ ticket: ticket.id, kind: 'context' });
  } else if (cmd.type === 'ThreadUnfollowed' && current) {
    ticket.threads = ticket.threads.filter((t) => t.thread !== ref);
    const thread = b.thread(ref);
    thread.subscriptions = thread.subscriptions.filter((s) => s.ticket !== ticket.id);
  }
  b.reply = { type: 'subscription', ok: true };
}
