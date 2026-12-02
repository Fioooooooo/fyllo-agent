import type { TicketId } from '../domain/common.js';
import type { Disposition } from '../domain/events.js';
import type { Trigger } from '../domain/trigger.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { admitAndRoute, dispose } from './receive.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/**
 * The `handback` protocol tool (design 04, "Workers"): a Trigger delivered to this Ticket is
 * not its work. The Input is marked handed back (consumed, and it no longer counts as a person
 * answering). If this Ticket owned the Trigger, it passes to the next Ticket that owns one of
 * its Threads and hasn't handed it back; with none left, it goes through Gate → Match → route,
 * as if no Ticket owned it. Until the router exists, "route" means it waits on its Thread.
 */
export function handedBack(b: TransitionBuilder, cmd: Of<'HandedBack'>): void {
  const problem = handbackProblem(b, cmd);
  const trigger = b.state.triggers.get(cmd.trigger);
  const ticket = problem === undefined ? b.ticket(cmd.ticket) : undefined;
  const input = ticket?.inputs.find((i) => i.kind === 'trigger' && i.trigger === cmd.trigger);
  if (!ticket || !input || !trigger) {
    b.reply = { type: 'handback', ok: false, reason: problem ?? 'not an Input of this ticket' };
    return;
  }
  input.handedBack = { reason: cmd.reason.trim(), at: b.env.now };
  input.consumed = true;

  const record = b.state.dispositions.get(trigger.id);
  const {
    id: _id,
    at: _at,
    ...previous
  } = record ?? {
    id: trigger.id,
    at: trigger.receivedAt,
    deliveredTo: [ticket.id],
  };
  const disposition: Disposition = structuredClone(previous);
  disposition.handedBackBy = [...(disposition.handedBackBy ?? []), ticket.id];

  let result: string;
  if (disposition.ownedBy !== ticket.id) {
    result = 'Noted. It was not owned by this ticket, so nothing else changes.';
  } else {
    delete disposition.ownedBy;
    const next = nextOwner(b, trigger, disposition);
    if (next) {
      disposition.ownedBy = next;
      result = `It now belongs to ticket ${next}.`;
    } else {
      // Clear what an earlier pass decided; this is a fresh pass through Gate and Match.
      delete disposition.admission;
      delete disposition.decision;
      delete disposition.routing;
      admitAndRoute(b, trigger, disposition);
      result = describe(disposition);
    }
  }
  dispose(b, { ...trigger, receivedAt: record?.at ?? trigger.receivedAt }, disposition);
  b.reply = { type: 'handback', ok: true, result };
}

function handbackProblem(b: TransitionBuilder, cmd: Of<'HandedBack'>): string | undefined {
  const ticket = b.peekTicket(cmd.ticket);
  if (ticket?.status !== 'open') return 'this ticket has ended';
  if (cmd.trigger === ticket.origin) {
    return "this is the ticket's own request; if it is not yours to do, report state 'dropped'";
  }
  const input = ticket.inputs.find((i) => i.kind === 'trigger' && i.trigger === cmd.trigger);
  if (!input) return `trigger '${cmd.trigger}' is not an Input of this ticket`;
  if (input.handedBack) return 'it was already handed back';
  if (cmd.reason.trim() === '') return 'reason must not be empty';
  if (!b.state.triggers.has(cmd.trigger)) return `trigger '${cmd.trigger}' is not stored`;
  return undefined;
}

/**
 * The next owner: an open Ticket that got the Trigger, owns one of its Threads, and hasn't
 * handed it back. In subscription order, the same order that chose the first owner.
 */
function nextOwner(
  b: TransitionBuilder,
  trigger: Trigger,
  disposition: Disposition,
): TicketId | undefined {
  if (trigger.actor.kind !== 'human') return undefined;
  const skip = new Set(disposition.handedBackBy);
  for (const ref of trigger.threads) {
    for (const sub of b.thread(ref).subscriptions) {
      if (sub.kind !== 'owner' || skip.has(sub.ticket)) continue;
      if (!disposition.deliveredTo.includes(sub.ticket)) continue;
      if (b.peekTicket(sub.ticket)?.status === 'open') return sub.ticket;
    }
  }
  return undefined;
}

function describe(d: Disposition): string {
  if (d.decision?.kind === 'accept') {
    return `It started ticket ${d.decision.ticket} (playbook ${d.decision.playbook}).`;
  }
  if (d.routing) return 'It waits for the router to decide.';
  if (d.decision) return `It was not taken up (${d.decision.kind}: ${d.decision.reason}).`;
  return 'Noted.';
}
