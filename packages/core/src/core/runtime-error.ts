import type { Assignment, Ticket } from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { recoveryNote, restart } from './recover.js';
import { closeSession, endTicket, liveAssignment } from './worker.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/** New Assignments after transient runtime errors in a row, before the Ticket fails. */
export const RUNTIME_RETRIES = 2;
/** Delay before the first retry; it doubles for each further one. */
export const RUNTIME_RETRY_DELAY_MS = 10_000;

/** What people are told when the Ticket fails because the runtime kept failing. */
export const RUNTIME_FAILURE_MESSAGE =
  'I stopped working on this: the agent failed and could not recover. A person needs to look at it.';

/**
 * A runtime error ended the worker's turn (design 01, "Assignment"). A transient error gets a
 * new Assignment in a fresh session, with a recovery note, after a backoff, up to
 * `RUNTIME_RETRIES` times in a row. A permanent error, or one more transient error, ends the
 * Ticket as `failed` and tells people.
 */
export function runtimeError(b: TransitionBuilder, cmd: Of<'RuntimeError'>): void {
  const current = b.peekTicket(cmd.ticket);
  const live = current && liveAssignment(current);
  if (current?.status !== 'open' || live?.status !== 'running') {
    b.reply = { type: 'ignored', reason: 'no running assignment' };
    return;
  }
  const ticket = b.ticket(cmd.ticket) as Ticket;
  const old = liveAssignment(ticket) as Assignment;
  old.inTurn = false;
  old.error = cmd.message;
  const retries = retriesInARow(ticket, old);

  if (cmd.transient && retries < RUNTIME_RETRIES) {
    old.status = 'ended';
    old.endReason = 'retry';
    old.endedAt = b.env.now;
    closeSession(b, ticket, old); // the next Assignment starts a fresh session
    const delay = RUNTIME_RETRY_DELAY_MS * 2 ** retries;
    restart(
      b,
      ticket,
      old,
      recoveryNote(ticket, { error: cmd.message }),
      true,
      new Date(b.env.now.getTime() + delay),
    );
    return;
  }

  const playbook = b.state.config.playbooks.get(ticket.mandate.playbook);
  b.sendToTicket(ticket, RUNTIME_FAILURE_MESSAGE, playbook?.communication.maxWords ?? 100);
  endTicket(b, ticket, 'failed');
}

/** Assignments right before `current` that ended with `retry`. */
function retriesInARow(ticket: Ticket, current: Assignment): number {
  let n = 0;
  for (let i = ticket.assignments.indexOf(current) - 1; i >= 0; i--) {
    if (ticket.assignments[i]?.endReason !== 'retry') break;
    n += 1;
  }
  return n;
}
