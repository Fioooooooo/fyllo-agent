import type { ChannelAddress, TriggerId } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';
import { truncateWords } from './text.js';

/** The Source accepted a message: mark it `sent` in the ledger (ended tickets too). */
export function messageSent(b: TransitionBuilder, cmd: CommandOf<'MessageSent'>): void {
  const message = b.ticket(cmd.ticket)?.messages.find((m) => m.id === cmd.message);
  if (!message) {
    b.reply = { type: 'ignored', reason: `no message '${cmd.message}' on this ticket` };
    return;
  }
  if (message.status === 'sent') return;
  message.status = 'sent';
  message.sentAt = b.env.now;
  message.sourceMessageId = cmd.sourceMessageId;
}

/**
 * Queues `text` to the ticket's channels that have not received it yet (`ackOf`: see
 * `sendToTicket`). Returns false when every channel already had it.
 */
export function sendOnce(
  b: TransitionBuilder,
  ticket: Ticket,
  text: string,
  maxWords: number,
  ackOf?: TriggerId,
): boolean {
  const scanned = b.scan(text);
  const channels = channelsWithout(ticket, scanned.text, maxWords);
  if (channels.length === 0) return false;
  b.sendToTicket(ticket, scanned, maxWords, channels, ackOf);
  return true;
}

/**
 * The ticket's channels that have not yet received `text` (design 03, report rule 6): a
 * `queued` or `sent` ledger entry with the same text, after the `maxWords` cut and ignoring
 * differences in whitespace, counts as received.
 */
function channelsWithout(ticket: Ticket, text: string, maxWords: number): ChannelAddress[] {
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
