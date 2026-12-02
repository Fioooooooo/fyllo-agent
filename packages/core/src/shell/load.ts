import type { Command } from '../core/commands.js';
import type { CoreConfig, State } from '../core/state.js';
import type { ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord } from '../domain/events.js';
import type { Ticket } from '../domain/ticket.js';
import type { Thread, Trigger } from '../domain/trigger.js';
import type { Tx } from '../spi/store.js';

/** Reads the snapshot `decide` needs for one command (design 04, "The core's signature"). */
export async function loadState(tx: Tx, config: CoreConfig, command: Command): Promise<State> {
  const triggers = new Map<TriggerId, Trigger>();
  const threads = new Map<ThreadRef, Thread>();
  const tickets = new Map<TicketId, Ticket>();
  const dispositions = new Map<TriggerId, DispositionRecord>();

  const addTicket = async (id: TicketId) => {
    if (tickets.has(id)) return;
    const ticket = await tx.tickets.get(id);
    if (ticket) tickets.set(id, ticket);
  };

  if (command.type === 'Receive') {
    const existing = await tx.triggers.get(command.trigger.id);
    if (existing) {
      triggers.set(existing.id, existing);
    } else {
      for (const ref of command.trigger.threads) {
        const thread = await tx.threads.get(ref);
        if (!thread) continue;
        threads.set(ref, thread);
        for (const sub of thread.subscriptions) await addTicket(sub.ticket);
      }
    }
  } else if (command.type === 'HandedBack') {
    // The Trigger, its Threads and their tickets (the next owner), and its disposition.
    await addTicket(command.ticket);
    const trigger = await tx.triggers.get(command.trigger);
    if (trigger) {
      triggers.set(trigger.id, trigger);
      for (const ref of trigger.threads) {
        const thread = await tx.threads.get(ref);
        if (!thread) continue;
        threads.set(ref, thread);
        for (const sub of thread.subscriptions) await addTicket(sub.ticket);
      }
      const record = await tx.dispositions.get(trigger.id);
      if (record) dispositions.set(record.id, record);
    }
  } else {
    await addTicket(command.ticket);
  }
  return { config, triggers, threads, tickets, dispositions };
}
