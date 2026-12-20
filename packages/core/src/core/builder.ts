import type { ChannelAddress, ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord, DomainEvent } from '../domain/events.js';
import type { Decision, Ticket, TicketMessage } from '../domain/ticket.js';
import type { ToolCall } from '../domain/tool-call.js';
import type { Thread, Trigger } from '../domain/trigger.js';
import type { Effect } from './effects.js';
import type { Env, Reply, State, Transition } from './state.js';
import { truncateWords } from './text.js';

/**
 * Collects a Transition. Documents from the snapshot are cloned on first write, so `decide`
 * never mutates its input, and every touched document is upserted whole.
 */
export class TransitionBuilder {
  private readonly triggers: Trigger[] = [];
  private readonly threads = new Map<ThreadRef, Thread>();
  private readonly tickets = new Map<TicketId, Ticket>();
  private readonly decisions: Decision[] = [];
  private readonly dispositions: DispositionRecord[] = [];
  private readonly toolCalls: ToolCall[] = [];
  private readonly effects: Effect[] = [];
  private readonly events: DomainEvent[] = [];
  reply?: Reply;

  readonly state: State;
  readonly env: Env;

  constructor(state: State, env: Env) {
    this.state = state;
    this.env = env;
  }

  scan = (text: string) => this.state.config.scan?.(text) ?? { text, matches: 0 };

  addTrigger(trigger: Trigger): void {
    this.triggers.push(trigger);
  }

  /** The Thread for writing; created empty if it doesn't exist. */
  thread(id: ThreadRef): Thread {
    let thread = this.threads.get(id);
    if (!thread) {
      const existing = this.state.threads.get(id);
      thread = existing
        ? structuredClone(existing)
        : { id, triggers: [], subscriptions: [], batch: [] };
      this.threads.set(id, thread);
    }
    return thread;
  }

  /** A Ticket for reading: the written copy if there is one. */
  peekTicket(id: TicketId): Ticket | undefined {
    return this.tickets.get(id) ?? this.state.tickets.get(id);
  }

  /** A Ticket for writing, or undefined if it doesn't exist. */
  ticket(id: TicketId): Ticket | undefined {
    let ticket = this.tickets.get(id);
    if (!ticket) {
      const existing = this.state.tickets.get(id);
      if (!existing) return undefined;
      ticket = structuredClone(existing);
      this.tickets.set(id, ticket);
    }
    return ticket;
  }

  addTicket(ticket: Ticket): void {
    this.tickets.set(ticket.id, ticket);
  }

  decide(decision: Omit<Decision, 'id' | 'at'>): Decision {
    const full: Decision = { id: this.env.newId(), at: this.env.now, ...decision };
    this.decisions.push(full);
    return full;
  }

  disposition(record: DispositionRecord): void {
    this.dispositions.push(record);
  }

  toolCall(record: ToolCall): void {
    this.toolCalls.push(record);
  }

  effect(effect: Effect): void {
    this.effects.push(effect);
  }

  event(event: DomainEvent): void {
    this.events.push(event);
  }

  /**
   * Queues `text`, cut to `maxWords`, to the ticket's channels (all, or `channels`), in order
   * per channel, and records each message in the ticket's ledger (`ackOf`: it acknowledges
   * that Trigger).
   */
  sendToTicket(
    ticket: Ticket,
    { text, matches }: { text: string; matches: number },
    maxWords: number,
    channels: ChannelAddress[] = ticket.channels,
    ackOf?: TriggerId,
  ): void {
    const capped = truncateWords(text, maxWords);
    for (const to of channels) {
      const id = this.env.newId();
      const entry: TicketMessage = {
        id,
        to,
        text: capped,
        status: 'queued',
        queuedAt: this.env.now,
      };
      if (ackOf) entry.ackOf = ackOf;
      ticket.messages.push(entry);
      this.effect({
        kind: 'send_message',
        key: id,
        orderKey: `${ticket.id}:${to.source}:${to.target}`,
        payload: {
          message: { id, to, text: capped, ticket: ticket.id },
          ...(matches ? { redactions: matches } : {}),
        },
      });
    }
  }

  build(): Transition {
    const transition: Transition = {
      changes: {
        triggers: this.triggers,
        threads: [...this.threads.values()].filter((t) => changed(t, this.state.threads.get(t.id))),
        tickets: [...this.tickets.values()].filter((t) => changed(t, this.state.tickets.get(t.id))),
        decisions: this.decisions,
        dispositions: this.dispositions,
        toolCalls: this.toolCalls,
      },
      effects: this.effects,
      events: this.events,
    };
    if (this.reply) transition.reply = this.reply;
    return transition;
  }
}

/**
 * Documents are cloned for writing before a handler knows whether it will change them (a
 * refused report reads the ticket first). Unchanged copies are not upserted. Documents are
 * plain JSON-like data, so comparing their JSON is exact.
 */
function changed<T>(doc: T, original: T | undefined): boolean {
  return original === undefined || JSON.stringify(doc) !== JSON.stringify(original);
}
