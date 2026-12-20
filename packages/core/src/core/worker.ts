import type { TicketId } from '../domain/common.js';
import type { Playbook } from '../domain/playbook.js';
import {
  type Assignment,
  type AssignmentEndReason,
  type Input,
  type Report,
  type Ticket,
  type TicketOutcome,
  ticketInfo,
} from '../domain/ticket.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';
import { sessionOrderKey } from './effects.js';
import { sendOnce } from './outbox.js';
import { interruptToolCalls } from './tool-calls.js';
import { queueRelease } from './workspace.js';

/** The Assignment that is not ended, if any. A Ticket has at most one. */
function liveAssignment(ticket: Ticket): Assignment | undefined {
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

// Earlier lifetimes remain readable history, not pending work.
export function currentInputs(ticket: Ticket): Input[] {
  const first = ticket.assignments.findLast((a) => a.resumeInput)?.resumeInput;
  return first
    ? ticket.inputs.slice(ticket.inputs.findIndex((i) => i.id === first))
    : ticket.inputs;
}

/** The launch effect opened the session and sent the assignment card: deliver queued Inputs. */
export function assignmentStarted(b: TransitionBuilder, cmd: CommandOf<'AssignmentStarted'>): void {
  const ticket = openTicket(b, cmd.ticket);
  const assignment = ticket?.assignments.find((a) => a.id === cmd.assignment);
  if (!ticket || assignment?.status !== 'pending') {
    b.reply = { type: 'ignored', reason: 'no pending assignment to start' };
    return;
  }
  assignment.status = 'running';
  assignment.startedAt = b.env.now;
  assignment.inTurn = true; // the assignment card starts the first turn
  for (const input of currentInputs(ticket)) {
    if (input.id === assignment.resumeInput) input.assignment = assignment.id;
    else if (!input.assignment && !input.consumed)
      deliverInput(b, ticket, assignment, input, 'steer');
  }
}

/** Delivers `input` to the running `assignment`'s session. */
export function deliverInput(
  b: TransitionBuilder,
  ticket: Ticket,
  assignment: Assignment,
  input: Input,
  mode: 'steer' | 'queue',
): void {
  input.assignment = assignment.id;
  b.effect({
    kind: 'deliver_input',
    key: `${ticket.id}:${input.id}`,
    orderKey: sessionOrderKey(ticket.id),
    payload: { ticket: ticket.id, assignment: assignment.id, input: input.id, mode },
  });
}

export function turnStarted(b: TransitionBuilder, cmd: CommandOf<'TurnStarted'>): void {
  const running = runningAssignment(b, cmd.ticket, 'no running assignment');
  if (!running) return;
  const { ticket, assignment } = running;
  assignment.inTurn = true;
  ticket.turns = (ticket.turns ?? 0) + 1;
  const max = b.state.config.playbooks.get(ticket.mandate.playbook)?.limits?.maxTurns;
  if (max !== undefined && ticket.turns > max) block(b, ticket, assignment, 'maxTurns');
}

/**
 * The turn ended. A Ticket that ended during the turn gets its session closed now; an open
 * Ticket becomes idle until the next Input.
 */
export function turnEnded(b: TransitionBuilder, cmd: CommandOf<'TurnEnded'>): void {
  const ticket = b.ticket(cmd.ticket);
  const assignment = ticket?.assignments.findLast((a) => a.inTurn);
  if (!ticket || !assignment) {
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
    // Resume already queued the close before the next launch.
    if (assignment !== ticket.assignments.at(-1)) return;
    closeSession(b, ticket, assignment);
    // The release queued at the end waited for this turn; queued again, it is due now.
    if (ticket.status === 'ended' && ticket.outcome) queueRelease(b, ticket, ticket.outcome);
    return;
  }
  if (cmd.lastText !== undefined) ticket.lastTurnText = cmd.lastText;
  checkTurns(b, ticket, assignment);
}

export function checkTurns(b: TransitionBuilder, ticket: Ticket, assignment: Assignment): boolean {
  const max = b.state.config.playbooks.get(ticket.mandate.playbook)?.limits?.maxTurns;
  if (max === undefined || (ticket.turns ?? 0) < max) return false;
  block(b, ticket, assignment, 'maxTurns');
  return true;
}

export function turnStalled(b: TransitionBuilder, cmd: CommandOf<'TurnStalled'>): void {
  const ticket = b.ticket(cmd.ticket);
  const assignment = ticket?.assignments.findLast((a) => a.inTurn);
  if (ticket && assignment) block(b, ticket, assignment, 'stallMs');
}

function block(
  b: TransitionBuilder,
  ticket: Ticket,
  assignment: Assignment,
  limit: NonNullable<Assignment['limit']>,
) {
  assignment.limit = limit;
  assignment.inTurn = false;
  // A final report may have ended the Ticket while the runtime is still in its turn.
  if (assignment.status !== 'ended') endAssignment(assignment, 'limit_exceeded', b.env.now);
  interruptToolCalls(b, ticket);
  closeSession(b, ticket, assignment);
}

export function inputConsumed(b: TransitionBuilder, cmd: CommandOf<'InputConsumed'>): void {
  const input = b.ticket(cmd.ticket)?.inputs.find((i) => i.id === cmd.input);
  if (!input) {
    b.reply = { type: 'ignored', reason: `unknown input '${cmd.input}'` };
    return;
  }
  input.consumed = true;
}

/** Validates a report (design 03 "Stages, evidence and reports") and applies it. */
export function workerReported(b: TransitionBuilder, cmd: CommandOf<'WorkerReported'>): void {
  const ticket = openTicket(b, cmd.ticket);
  const assignment = ticket && liveAssignment(ticket);
  if (!ticket || !assignment || (assignment.status === 'pending' && assignment.resumeInput)) {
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
    if (text) alreadySent = !sendOnce(b, ticket, text, playbook.communication.maxWords);
  }

  // 4. Terminal stage, or a dropped report, ends the ticket.
  const outcome: TicketOutcome | undefined =
    target?.terminal ?? (input.state === 'dropped' ? 'dropped' : undefined);
  if (outcome) endTicket(b, ticket, outcome);

  b.reply = { type: 'report', ok: true, stage: ticket.stage, status: ticket.status };
  if (alreadySent) b.reply.alreadySent = true;
}

function shouldPost(
  playbook: Playbook,
  input: CommandOf<'WorkerReported'>['report'],
  moved: boolean,
) {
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
    endAssignment(assignment, 'ticket_ended', b.env.now);
    // Let the current turn finish; the session is closed when it ends.
    if (!assignment.inTurn) closeSession(b, ticket, assignment);
  }
  queueRelease(b, ticket, outcome);
  b.event({ type: 'ticket.ended', ticket: ticketInfo(ticket) });
}

export function endAssignment(
  assignment: Assignment,
  reason: AssignmentEndReason,
  now: Date,
): void {
  assignment.status = 'ended';
  assignment.endReason = reason;
  assignment.endedAt = now;
}

export function closeSession(b: TransitionBuilder, ticket: Ticket, assignment: Assignment): void {
  // A stalled turn must be interrupted before a queued workspace release can proceed.
  const unblocksRelease = assignment.limit === 'stallMs' && assignment.endReason === 'ticket_ended';
  b.effect({
    kind: 'close_session',
    key: assignment.session,
    ...(unblocksRelease ? {} : { orderKey: sessionOrderKey(ticket.id) }),
    payload: {
      ticket: ticket.id,
      session: assignment.session,
      ...(assignment.limit ? { interrupt: true as const } : {}),
    },
  });
}

function openTicket(b: TransitionBuilder, id: TicketId): Ticket | undefined {
  const ticket = b.peekTicket(id);
  return ticket?.status === 'open' ? b.ticket(id) : undefined;
}

/**
 * The open ticket, for writing, and its running Assignment. Without one, replies `ignored`
 * with `reason`.
 */
export function runningAssignment(
  b: TransitionBuilder,
  id: TicketId,
  reason: string,
): { ticket: Ticket; assignment: Assignment } | undefined {
  const ticket = openTicket(b, id);
  const assignment = ticket?.assignments.find((a) => a.status === 'running');
  if (!ticket || !assignment) {
    b.reply = { type: 'ignored', reason };
    return undefined;
  }
  return { ticket, assignment };
}
