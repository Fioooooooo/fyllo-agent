import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { channelsWithout } from './outbox.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/**
 * The `ack` protocol tool (design 04, "Workers"): confirm a person's request once, on the
 * Ticket's channels. Allowed for a Trigger from a person that is the Ticket's origin (only when
 * the playbook's `communication.ack` is `worker`) or was delivered to it as an Input. One
 * acknowledgement per Trigger; the playbook's ack template counts as one.
 */
export function workerAcked(b: TransitionBuilder, cmd: Of<'WorkerAcked'>): void {
  const problem = ackProblem(b, cmd);
  const ticket = problem === undefined ? b.ticket(cmd.ticket) : undefined;
  const playbook = ticket && b.state.config.playbooks.get(ticket.mandate.playbook);
  if (!ticket || !playbook) {
    b.reply = { type: 'ack', ok: false, reason: problem ?? 'this ticket has ended' };
    return;
  }
  const text = cmd.text.trim();
  const { maxWords } = playbook.communication;
  const channels = channelsWithout(ticket, text, maxWords);
  if (channels.length > 0) b.sendToTicket(ticket, text, maxWords, channels, cmd.trigger);
  b.reply = { type: 'ack', ok: true };
  if (channels.length === 0) b.reply.alreadySent = true;
}

/** Why the ack is refused, or undefined when it is allowed. */
function ackProblem(b: TransitionBuilder, cmd: Of<'WorkerAcked'>): string | undefined {
  const ticket = b.peekTicket(cmd.ticket);
  if (ticket?.status !== 'open') return 'this ticket has ended';
  const playbook = b.state.config.playbooks.get(ticket.mandate.playbook);
  if (!playbook) return `playbook '${ticket.mandate.playbook}' is no longer configured`;

  const isOrigin = cmd.trigger === ticket.origin;
  const input = ticket.inputs.find((i) => i.kind === 'trigger' && i.trigger === cmd.trigger);
  if (!isOrigin && !input) {
    return `trigger '${cmd.trigger}' is not this ticket's request or one of its Inputs`;
  }
  const fromHuman = isOrigin ? ticket.mandate.actor.kind === 'human' : input?.fromHuman === true;
  if (!fromHuman) return 'only a request from a person is acknowledged';
  if (ticket.messages.some((m) => m.ackOf === cmd.trigger)) {
    return 'this request was already acknowledged';
  }
  if (isOrigin && playbook.communication.ack !== 'worker') {
    return "this playbook doesn't acknowledge new requests; report when you have a result";
  }
  if (cmd.text.trim() === '') return 'text must not be empty';
  return undefined;
}
