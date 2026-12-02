import type { ChannelAddress } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { truncateWords } from './text.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/** The Source accepted a message: mark it `sent` in the ledger (ended tickets too). */
export function messageSent(b: TransitionBuilder, cmd: Of<'MessageSent'>): void {
  const entry = b.peekTicket(cmd.ticket)?.messages.find((m) => m.id === cmd.message);
  if (!entry) {
    b.reply = { type: 'ignored', reason: `no message '${cmd.message}' on this ticket` };
    return;
  }
  if (entry.status === 'sent') return;
  const message = b.ticket(cmd.ticket)?.messages.find((m) => m.id === cmd.message);
  if (!message) return;
  message.status = 'sent';
  message.sentAt = b.env.now;
  message.sourceMessageId = cmd.sourceMessageId;
}

/**
 * The ticket's channels that have not yet received `text` (design 03, report rule 6): a
 * `queued` or `sent` ledger entry with the same text, after the `maxWords` cut and ignoring
 * differences in whitespace, counts as received.
 */
export function channelsWithout(ticket: Ticket, text: string, maxWords: number): ChannelAddress[] {
  const wanted = normalize(truncateWords(text, maxWords));
  return ticket.channels.filter(
    (to) =>
      !ticket.messages.some(
        (m) =>
          m.status !== 'failed' &&
          m.to.source === to.source &&
          m.to.target === to.target &&
          normalize(m.text) === wanted,
      ),
  );
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}
