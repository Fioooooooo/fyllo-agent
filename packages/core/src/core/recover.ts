import type { Assignment, Input, Ticket } from '../domain/ticket.js';
import type { ToolCallEntry } from '../domain/tool-call.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';
import { interruptToolCalls } from './tool-calls.js';
import { addAssignment, endAssignment, queueLaunch, runningAssignment } from './worker.js';

/**
 * Recovery on start (design 04, "Recovery"): the host stopped while the ticket's Assignment
 * was running, so its session is gone. End it with `host_restart` and start a new one with a
 * recovery note. A worker that was mid-turn or has unread work relaunches now. Others wait
 * for the next Input. Unconsumed Inputs are delivered again to the new Assignment. Tool calls
 * still running become `interrupted`, and the note names them.
 */
export function recover(b: TransitionBuilder, cmd: CommandOf<'Recover'>): void {
  const running = runningAssignment(b, cmd.ticket, 'no running assignment to recover');
  if (!running) return;
  const { ticket, assignment: old } = running;
  const wasInTurn = old.inTurn;
  endAssignment(old, 'host_restart', b.env.now);
  old.inTurn = false;
  const interrupted = interruptToolCalls(b, ticket);
  const note = recoveryNote(ticket, wasInTurn ? 'turn' : 'idle', interrupted, b.scan);
  const unread = ticket.inputs.some((i) => i.kind !== 'recovery' && !i.consumed);
  restart(b, ticket, old, note, wasInTurn || unread);
}

/**
 * Starts a new Assignment after `old` ended without the ticket ending: re-queues Inputs `old`
 * never consumed, adds `note` as a `recovery` Input, and launches now (`launch: true`, or at
 * `notBefore`) or when the next Input arrives (`launch: false`).
 */
export function restart(
  b: TransitionBuilder,
  ticket: Ticket,
  old: Assignment,
  note: string,
  launch: boolean,
  notBefore?: Date,
): Assignment {
  for (const input of ticket.inputs) {
    if (input.assignment === old.id && !input.consumed) delete input.assignment;
  }
  const next = addAssignment(b, ticket);
  const recovery: Input = {
    id: b.env.newId(),
    kind: 'recovery',
    text: note,
    at: b.env.now,
    consumed: false,
  };
  ticket.inputs.push(recovery);
  if (launch) queueLaunch(b, ticket, next, notBefore);
  else next.waitsForInput = true;
  return next;
}

const SUMMARY_CAP = 600;
const MESSAGE_CAP = 200;

/**
 * What a worker is told after its session was lost: what happened, what to check before
 * repeating anything, the tool calls that were cut off, its last report, and the messages
 * people already received.
 */
export function recoveryNote(
  ticket: Ticket,
  cause: 'turn' | 'idle' | { error: string },
  interrupted: readonly ToolCallEntry[] = [],
  scan: (text: string) => { text: string } = (text) => ({ text }),
): string {
  const what =
    cause === 'turn'
      ? 'The host restarted during your turn.'
      : cause === 'idle'
        ? 'The host restarted while you were waiting.'
        : `Your previous session failed: ${cap(scan(cause.error).text, MESSAGE_CAP)}`;
  const lines = [
    `${what} This is a new session; your earlier conversation is gone.`,
    'Check your workspace, git state and the external systems before repeating any outside action.',
  ];

  if (interrupted.length > 0) {
    lines.push(
      '',
      'These tool calls were running when the host stopped. They may or may not have taken effect; check before calling them again:',
    );
    for (const e of interrupted) {
      lines.push(`- #${e.n} ${e.tool} (arguments: read ticket/${ticket.id}/tool/${e.n})`);
    }
  }

  const last = ticket.reports.at(-1);
  if (last) {
    lines.push(
      '',
      `Your last report: state ${last.state}, stage ${ticket.stage}. Summary: ${cap(scan(last.summary).text, SUMMARY_CAP)}`,
    );
  } else {
    lines.push('', `You have not reported yet. The ticket is in stage ${ticket.stage}.`);
  }

  const told = ticket.messages.filter((m) => m.status !== 'failed');
  if (told.length > 0) {
    lines.push('', 'People have already been sent these messages. Do not send them again:');
    for (const m of told) {
      lines.push(
        `- to ${m.to.source}:${m.to.target}: ${JSON.stringify(cap(scan(m.text).text, MESSAGE_CAP))}`,
      );
    }
  }

  const unread = ticket.inputs.filter((i) => !i.consumed && i.kind !== 'recovery').length;
  if (unread > 0) {
    lines.push('', `${unread} message(s) you had not read yet follow this note.`);
  }
  return lines.join('\n');
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
