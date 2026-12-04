import type { TicketId } from '../domain/common.js';
import type { Playbook } from '../domain/playbook.js';
import {
  type Assignment,
  type Report,
  type Ticket,
  type TicketOutcome,
  ticketInfo,
} from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { sessionOrderKey } from './effects.js';
import { channelsWithout } from './outbox.js';
import { queueRelease } from './workspace.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/** The Assignment that is not ended, if any. A Ticket has at most one. */
export function liveAssignment(ticket: Ticket): Assignment | undefined {
  return ticket.assignments.find((a) => a.status !== 'ended');
}

/** Adds a pending Assignment on the ticket's worker session. */
export function addAssignment(b: TransitionBuilder, ticket: Ticket): Assignment {
  const assignment: Assignment = {
    id: b.env.newId(),
    session: `worker:${ticket.id}`,
    status: 'pending',
    inTurn: false,
    createdAt: b.env.now,
  };
  ticket.assignments.push(assignment);
  return assignment;
}

/** Queues the effect that opens the session and sends the assignment card. */
export function queueLaunch(
  b: TransitionBuilder,
  ticket: Ticket,
  assignment: Assignment,
  notBefore?: Date,
): void {
  b.effect({
    kind: 'launch',
    key: assignment.id,
    orderKey: sessionOrderKey(ticket.id),
    payload: { ticket: ticket.id, assignment: assignment.id },
    ...(notBefore ? { notBefore } : {}),
  });
}

/** An Input arrived: launch an Assignment that was waiting for one. */
export function wakeIfWaiting(b: TransitionBuilder, ticket: Ticket): void {
  const live = liveAssignment(ticket);
  if (live?.status !== 'pending' || !live.waitsForInput) return;
  delete live.waitsForInput;
  queueLaunch(b, ticket, live);
}

/** The launch effect opened the session and sent the assignment card: deliver queued Inputs. */
export function assignmentStarted(b: TransitionBuilder, cmd: Of<'AssignmentStarted'>): void {
  const ticket = openTicket(b, cmd.ticket);
  const assignment = ticket?.assignments.find((a) => a.id === cmd.assignment);
  if (!ticket || assignment?.status !== 'pending') {
    b.reply = { type: 'ignored', reason: 'no pending assignment to start' };
    return;
  }
  assignment.status = 'running';
  assignment.startedAt = b.env.now;
  assignment.inTurn = true; // the assignment card starts the first turn
  // Recovery notes go first, so the worker reads them before anything that waited.
  const waiting = ticket.inputs.filter((i) => !i.assignment && !i.consumed);
  const ordered = [
    ...waiting.filter((i) => i.kind === 'recovery'),
    ...waiting.filter((i) => i.kind !== 'recovery'),
  ];
  for (const input of ordered) {
    input.assignment = assignment.id;
    b.effect({
      kind: 'deliver_input',
      key: `${ticket.id}:${input.id}`,
      orderKey: sessionOrderKey(ticket.id),
      payload: { ticket: ticket.id, assignment: assignment.id, input: input.id, mode: 'steer' },
    });
  }
}

export function turnStarted(b: TransitionBuilder, cmd: Of<'TurnStarted'>): void {
  const assignment = runningAssignment(b, cmd.ticket);
  if (!assignment) {
    b.reply = { type: 'ignored', reason: 'no running assignment' };
    return;
  }
  assignment.inTurn = true;
}

/**
 * The turn ended. A Ticket that ended during the turn gets its session closed now; an open
 * Ticket becomes idle until the next Input.
 */
export function turnEnded(b: TransitionBuilder, cmd: Of<'TurnEnded'>): void {
  const ticket = b.ticket(cmd.ticket);
  const assignment = ticket?.assignments.at(-1);
  if (!ticket || !assignment?.inTurn) {
    b.reply = { type: 'ignored', reason: 'no turn in progress' };
    return;
  }
  assignment.inTurn = false;
  if (cmd.consumeDelivered) {
    for (const input of ticket.inputs) {
      if (input.assignment === assignment.id) input.consumed = true;
    }
  }
  if (assignment.status === 'ended') {
    closeSession(b, ticket, assignment);
    // The release queued at the end waited for this turn; queued again, it is due now.
    if (ticket.status === 'ended' && ticket.outcome) queueRelease(b, ticket, ticket.outcome);
    return;
  }
  if (cmd.lastText !== undefined) ticket.lastTurnText = cmd.lastText;
}

export function inputConsumed(b: TransitionBuilder, cmd: Of<'InputConsumed'>): void {
  const input = b.ticket(cmd.ticket)?.inputs.find((i) => i.id === cmd.input);
  if (!input) {
    b.reply = { type: 'ignored', reason: `unknown input '${cmd.input}'` };
    return;
  }
  input.consumed = true;
}

/** Validates a report (design 03 "Stages, evidence and reports") and applies it. */
export function workerReported(b: TransitionBuilder, cmd: Of<'WorkerReported'>): void {
  const ticket = openTicket(b, cmd.ticket);
  const assignment = ticket && liveAssignment(ticket);
  if (!ticket || !assignment) {
    b.reply = { type: 'report', ok: false, reason: 'this ticket has ended; nothing to report on' };
    return;
  }
  const playbook = b.state.config.playbooks.get(ticket.mandate.playbook);
  if (!playbook) {
    b.reply = {
      type: 'report',
      ok: false,
      reason: `playbook '${ticket.mandate.playbook}' is no longer configured`,
    };
    return;
  }

  const { report: input } = cmd;
  const from = ticket.stage;
  const to = input.stage ?? from;
  const current = playbook.stages[from];
  const target = playbook.stages[to];

  // 1. The transition must be allowed.
  if (to !== from && (!current?.next.includes(to) || !target)) {
    b.reply = {
      type: 'report',
      ok: false,
      reason: `cannot move from stage '${from}' to '${to}'`,
      allowedStages: current?.next ?? [],
    };
    return;
  }

  // 2. Evidence required to enter the target stage must be present.
  if (to !== from) {
    const have = new Set([
      ...ticket.evidence.map((e) => e.name),
      ...(input.evidence ?? []).map((e) => e.name),
    ]);
    const missing = (target?.evidence ?? []).filter((name) => !have.has(name));
    if (missing.length > 0) {
      b.reply = {
        type: 'report',
        ok: false,
        reason: `stage '${to}' requires evidence: ${missing.join(', ')}`,
        missingEvidence: missing,
      };
      return;
    }
  }

  // Accepted.
  const report: Report = {
    ...structuredClone(input),
    id: b.env.newId(),
    assignment: assignment.id,
    at: b.env.now,
    stageBefore: from,
  };
  ticket.reports.push(report);
  for (const e of input.evidence ?? []) {
    ticket.evidence.push({ ...e, at: b.env.now, report: report.id });
  }
  if (to !== from) {
    ticket.stage = to;
    b.event({ type: 'ticket.stage', ticket: ticketInfo(ticket), from, to });
  }

  // 5. Messages to people.
  // 6. …unless the same text already went to that channel.
  let alreadySent = false;
  if (shouldPost(playbook, input, to !== from)) {
    const text = [input.message, input.question].filter(Boolean).join('\n\n');
    if (text) {
      const { maxWords } = playbook.communication;
      const channels = channelsWithout(ticket, text, maxWords);
      if (channels.length > 0) b.sendToTicket(ticket, text, maxWords, channels);
      else alreadySent = true;
    }
  }

  // 4. Terminal stage, or a dropped report, ends the ticket.
  const outcome: TicketOutcome | undefined =
    target?.terminal ?? (input.state === 'dropped' ? 'dropped' : undefined);
  if (outcome) endTicket(b, ticket, outcome);

  b.reply = { type: 'report', ok: true, stage: ticket.stage, status: ticket.status };
  if (alreadySent) b.reply.alreadySent = true;
}

function shouldPost(playbook: Playbook, input: Of<'WorkerReported'>['report'], moved: boolean) {
  return (
    input.state === 'ready' ||
    input.state === 'blocked' ||
    input.state === 'failed' ||
    Boolean(input.question) ||
    (playbook.communication.progress === 'stage' && moved)
  );
}

export function endTicket(b: TransitionBuilder, ticket: Ticket, outcome: TicketOutcome): void {
  ticket.status = 'ended';
  ticket.outcome = outcome;
  ticket.endedAt = b.env.now;
  const assignment = liveAssignment(ticket);
  if (assignment) {
    assignment.status = 'ended';
    assignment.endReason = 'ticket_ended';
    assignment.endedAt = b.env.now;
    // Let the current turn finish; the session is closed when it ends.
    if (!assignment.inTurn) closeSession(b, ticket, assignment);
  }
  queueRelease(b, ticket, outcome);
  b.event({ type: 'ticket.ended', ticket: ticketInfo(ticket) });
}

export function closeSession(b: TransitionBuilder, ticket: Ticket, assignment: Assignment): void {
  b.effect({
    kind: 'close_session',
    key: assignment.session,
    orderKey: sessionOrderKey(ticket.id),
    payload: { ticket: ticket.id, session: assignment.session },
  });
}

function openTicket(b: TransitionBuilder, id: TicketId): Ticket | undefined {
  const ticket = b.peekTicket(id);
  return ticket?.status === 'open' ? b.ticket(id) : undefined;
}

function runningAssignment(b: TransitionBuilder, id: TicketId): Assignment | undefined {
  return openTicket(b, id)?.assignments.find((a) => a.status === 'running');
}
