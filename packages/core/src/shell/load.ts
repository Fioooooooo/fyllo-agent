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
  /** The Threads and the tickets subscribed to them. */
  const addThreads = async (refs: readonly ThreadRef[]) => {
    for (const ref of refs) {
      const thread = await tx.threads.get(ref);
      if (!thread) continue;
      threads.set(ref, thread);
      for (const sub of thread.subscriptions) await addTicket(sub.ticket);
    }
  };

  if (command.type === 'Receive') {
    const existing = await tx.triggers.get(command.trigger.id);
    if (existing) {
      triggers.set(existing.id, existing);
    } else {
      await addThreads(command.trigger.threads);
    }
  } else if (
    command.type === 'HandedBack' ||
    command.type === 'RouterDecided' ||
    command.type === 'RouterFinished' ||
    command.type === 'RouterDelivered'
  ) {
    // The Trigger, its Threads and their tickets (the next owner), and its disposition.
    if (command.type === 'HandedBack') await addTicket(command.ticket);
    const trigger = await tx.triggers.get(command.trigger);
    if (trigger) {
      triggers.set(trigger.id, trigger);
      if (command.type === 'HandedBack') await addThreads(trigger.threads);
      else {
        const thread = await tx.threads.get(trigger.threads[0] as ThreadRef);
        if (thread) threads.set(thread.id, thread);
      }
      const record = await tx.dispositions.get(trigger.id);
      if (record) dispositions.set(record.id, record);
    }
  } else {
    await addTicket(command.ticket);
  }
  return { config, triggers, threads, tickets, dispositions };
}
