import type { TicketId } from '../domain/common.js';
import type { Disposition, DispositionRecord } from '../domain/events.js';
import type { Admission } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import { shortNameFor } from '../domain/short-name.js';
import { type Decision, type Input, type Ticket, ticketInfo } from '../domain/ticket.js';
import type { Trigger } from '../domain/trigger.js';
import type { TransitionBuilder } from './builder.js';
import type { CommandOf } from './commands.js';
import { titleFrom, truncateWords } from './text.js';
import {
  addAssignment,
  closeSession,
  deliverInput,
  endAssignment,
  endTicket,
  queueLaunch,
  wakeIfWaiting,
} from './worker.js';
import { queuePrepare } from './workspace.js';

/**
 * Receive → Thread → fan-out → Gate → Match → accept / route / ignore.
 * See design 04 "End-to-end flow", steps 1–6.
 */
export function receive(
  b: TransitionBuilder,
  { source, trigger: input }: CommandOf<'Receive'>,
): void {
  if (b.state.triggers.has(input.id)) {
    b.reply = { type: 'receive', result: 'duplicate' };
    return;
  }
  b.reply = { type: 'receive', result: 'accepted' };

  // 1. Store the Trigger and append it to its Threads.
  const trigger: Trigger = { ...structuredClone(input), source, receivedAt: b.env.now };
  b.addTrigger(trigger);
  for (const ref of trigger.threads) b.thread(ref).triggers.push(trigger.id);

  // 2. Fan-out to live subscribers. A human Trigger on an owner Thread belongs to that Ticket.
  const disposition: Disposition = { deliveredTo: [] };
  const ended = new Set<Ticket>();
  for (const ref of trigger.threads) {
    for (const sub of b.thread(ref).subscriptions) {
      const ticket = b.state.tickets.get(sub.ticket);
      if (!ticket) continue;
      const owner = sub.kind === 'owner' && trigger.actor.kind === 'human';
      if (ticket.status === 'ended') {
        if (owner) ended.add(ticket);
        continue;
      }
      if (owner) disposition.ownedBy ??= ticket.id;
      if (!disposition.deliveredTo.includes(ticket.id)) {
        deliverTrigger(b, ticket.id, trigger);
        disposition.deliveredTo.push(ticket.id);
      }
    }
  }
  if (!disposition.ownedBy) admitAndRoute(b, trigger, disposition, ended);
  dispose(b, trigger, disposition);
}

/**
 * Steps 3–5 for a Trigger no Ticket owns: Gate → Match → accept / route / ignore. Fills in
 * `disposition`. Also used when a worker hands a Trigger back.
 */
export function admitAndRoute(
  b: TransitionBuilder,
  trigger: Trigger,
  disposition: Disposition,
  ended?: ReadonlySet<Ticket>,
): void {
  // 3. Gate.
  const admission = b.state.config.gate.admit(trigger, {
    threadHasLiveTicket: disposition.deliveredTo.length > 0,
  });
  disposition.admission = admission;
  if (admission.strength === 'none') {
    decideIgnore(b, trigger, disposition, `gate: ${admission.reason}`);
    return;
  }

  // A follow-up needs its own admission before we recheck the original grant.
  for (const ticket of ended ?? []) {
    if (!resume(b, ticket, trigger)) continue;
    disposition.ownedBy = ticket.id;
    disposition.deliveredTo.push(ticket.id);
    return;
  }

  const { start, candidates } = matchPlaybooks(b, trigger, admission);
  if (start) startTicket(b, trigger, admission, start, disposition);
  else if (candidates) queueForRouter(b, trigger, candidates, disposition);
  else decideIgnore(b, trigger, disposition, 'no playbook matched');
}

/** The same selection rules apply on entry and when rechecking a Mandate. */
function matchPlaybooks(b: TransitionBuilder, trigger: Trigger, admission: Admission) {
  const playbooks = [...b.state.config.playbooks.values()];
  const starts: Playbook[] = [];
  const candidates: Playbook[] = [];
  for (const playbook of playbooks) {
    const match = playbook.match(trigger, admission);
    if (match === 'start') starts.push(playbook);
    else if (match === 'candidate') candidates.push(playbook);
  }
  if (starts.length === 1) return { start: starts[0] };
  if (starts.length || candidates.length) return { candidates: [...starts, ...candidates] };
  if (admission.strength === 'explicit' && trigger.addressed) return { candidates: playbooks };
  return {};
}

const RESUME_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The follow-up may wake work but never changes the original grant. */
function resume(b: TransitionBuilder, ended: Ticket, trigger: Trigger): boolean {
  if (
    !ended.endedAt ||
    ended.outcome === 'stopped' ||
    b.env.now.getTime() - ended.endedAt.getTime() >= RESUME_WINDOW_MS
  )
    return false;
  const { mandate } = ended;
  const playbook = b.state.config.playbooks.get(mandate.playbook);
  const origin = b.state.triggers.get(ended.origin);
  if (!playbook || !origin || playbook.endOn?.(trigger, ticketInfo(ended))) return false;
  const admission = b.state.config.gate.admit(origin, { threadHasLiveTicket: false });
  if (
    admission.strength === 'none' ||
    (mandate.strength === 'explicit' && admission.strength !== 'explicit') ||
    (mandate.strength === 'inferred' && playbook.mode !== 'auto')
  )
    return false;
  const { start, candidates } = matchPlaybooks(b, origin, {
    ...admission,
    strength: mandate.strength,
  });
  if (start !== playbook && !(mandate.matchedBy === 'router' && candidates?.includes(playbook)))
    return false;

  const ticket = b.ticket(ended.id) as Ticket;
  const old = ticket.assignments.at(-1);
  // The previous turn may still be finishing. Its close precedes any new session effects.
  if (old?.inTurn) closeSession(b, ticket, old);
  ticket.status = 'open';
  delete ticket.outcome;
  delete ticket.endedAt;
  const stage = playbook.stages[ticket.stage];
  if (!stage || stage.terminal) ticket.stage = playbook.initialStage;
  const input = appendInput(b, ticket, trigger);
  const assignment = addAssignment(b, ticket);
  assignment.resumeInput = input.id;
  const max = playbook.limits?.maxTurns;
  if (max !== undefined && (ticket.turns ?? 0) >= max) {
    assignment.limit = 'maxTurns';
    endAssignment(assignment, 'limit_exceeded', b.env.now);
  } else {
    if (playbook.workspace) ticket.workspace = { kind: playbook.workspace };
    else delete ticket.workspace;
    queuePrepare(b, ticket);
    queueLaunch(b, ticket, assignment);
  }
  b.event({ type: 'ticket.resumed', ticket: ticketInfo(ticket) });
  return true;
}

function appendInput(b: TransitionBuilder, ticket: Ticket, trigger: Trigger): Input {
  const input: Input = {
    id: b.env.newId(),
    kind: 'trigger',
    trigger: trigger.id,
    fromHuman: trigger.actor.kind === 'human',
    text: trigger.text,
    at: b.env.now,
    consumed: false,
  };
  ticket.inputs.push(input);
  return input;
}

function deliverTrigger(b: TransitionBuilder, ticketId: TicketId, trigger: Trigger): void {
  const ticket = b.ticket(ticketId) as Ticket;
  const input = appendInput(b, ticket, trigger);
  const playbook = b.state.config.playbooks.get(ticket.mandate.playbook);
  const outcome = playbook?.endOn?.(trigger, ticketInfo(ticket));
  if (outcome) {
    endTicket(b, ticket, outcome);
    return;
  }
  wakeIfWaiting(b, ticket);
  const running = ticket.assignments.find((a) => a.status === 'running');
  // Inputs for a pending Assignment are delivered when it starts.
  if (running) deliverInput(b, ticket, running, input, running.inTurn ? 'steer' : 'queue');
}

function startTicket(
  b: TransitionBuilder,
  trigger: Trigger,
  admission: Exclude<Admission, { strength: 'none' }>,
  playbook: Playbook,
  disposition: Disposition,
  route?: CommandOf<'RouterDecided'> & { kind: 'accept' },
): void {
  if (admission.strength === 'inferred' && playbook.mode !== 'auto') {
    if (playbook.mode === 'off') {
      decideIgnore(b, trigger, disposition, `playbook '${playbook.id}' is off for inferred starts`);
      return;
    }
    const decision = b.decide({
      kind: 'would_accept',
      triggers: [trigger.id],
      by: 'engine',
      playbook: playbook.id,
      reason: `playbook '${playbook.id}' is in observe mode`,
    });
    disposition.decision = dispositionDecision(decision);
    return;
  }

  const id = b.env.newId();
  const raw = route?.title?.trim() || (trigger.title?.trim() ? trigger.title : trigger.text);
  const title = titleFrom(b.scan(raw).text);
  const primary = trigger.threads[0] as Trigger['threads'][number];
  const ticket: Ticket = {
    id,
    title,
    shortName: shortNameFor(playbook.id, title, id),
    mandate: {
      playbook: playbook.id,
      playbookVersion: playbook.version,
      strength: admission.strength,
      actor: trigger.actor,
      source: trigger.source,
      matchedBy: route ? 'router' : 'playbook',
      scope: title,
    },
    status: 'open',
    stage: playbook.initialStage,
    origin: trigger.id,
    data: structuredClone(trigger.data ?? {}),
    threads: [{ thread: primary, kind: 'owner' }],
    channels: structuredClone(trigger.replyTo),
    assignments: [],
    inputs: [],
    reports: [],
    evidence: [],
    messages: [],
    effectFailures: [],
    toolCalls: [],
    createdAt: b.env.now,
  };
  if (playbook.workspace) ticket.workspace = { kind: playbook.workspace };
  if (route?.note) ticket.routerNote = b.scan(route.note).text;
  b.addTicket(ticket);
  const assignment = addAssignment(b, ticket);
  b.thread(primary).subscriptions.push({ ticket: id, kind: 'owner' });

  const decision = b.decide({
    kind: 'accept',
    triggers: [trigger.id],
    by: route ? 'router' : 'engine',
    playbook: playbook.id,
    ticket: id,
    reason: route
      ? b.scan(route.reason).text
      : `playbook '${playbook.id}' matched (${admission.strength})`,
  });
  disposition.decision = dispositionDecision(decision);

  const { communication } = playbook;
  if (communication.ack === 'template' && communication.ackTemplate) {
    b.sendToTicket(
      ticket,
      b.scan(communication.ackTemplate(ticketInfo(ticket))),
      communication.maxWords,
      ticket.channels,
      trigger.id,
    );
  }
  queuePrepare(b, ticket);
  queueLaunch(b, ticket, assignment);
  b.event({ type: 'ticket.created', ticket: ticketInfo(ticket) });
}

function queueForRouter(
  b: TransitionBuilder,
  trigger: Trigger,
  candidates: Playbook[],
  disposition: Disposition,
): void {
  const primary = trigger.threads[0] as Trigger['threads'][number];
  const thread = b.thread(primary);
  const wasEmpty = thread.batch.length === 0;
  thread.batch.push(trigger.id);
  if (wasEmpty) {
    relay(b, primary);
  }
  disposition.routing = { thread: primary, candidates: candidates.map((p) => p.id) };
}

function decideIgnore(
  b: TransitionBuilder,
  trigger: Trigger,
  disposition: Disposition,
  reason: string,
): void {
  const decision = b.decide({ kind: 'ignore', triggers: [trigger.id], by: 'engine', reason });
  disposition.decision = dispositionDecision(decision);
}

/** A Decision as the disposition records it. */
function dispositionDecision(decision: Decision): NonNullable<Disposition['decision']> {
  const recorded: NonNullable<Disposition['decision']> = {
    kind: decision.kind,
    reason: decision.reason,
  };
  if (decision.playbook !== undefined) recorded.playbook = decision.playbook;
  if (decision.ticket !== undefined) recorded.ticket = decision.ticket;
  return recorded;
}

export function dispose(b: TransitionBuilder, trigger: Trigger, disposition: Disposition): void {
  b.disposition({ id: trigger.id, at: trigger.receivedAt, ...structuredClone(disposition) });
  b.event({ type: 'trigger.disposed', trigger: trigger.id, disposition });
}

/** One relay at a time. Keep its row until the turn finishes, even after a successful tool call. */
function relay(
  b: TransitionBuilder,
  thread: Trigger['threads'][number],
  delivery?: { trigger: Trigger['id']; attempt: number },
) {
  b.effect({
    kind: 'router_relay',
    key: thread,
    orderKey: 'router',
    payload: { thread, ...(delivery ? { delivery } : {}) },
    ...(delivery ? { notBefore: new Date(b.env.now.getTime() + 120_000) } : {}),
  });
}

export function routerCommand(
  b: TransitionBuilder,
  cmd: CommandOf<'RouterDecided' | 'RouterDelivered' | 'RouterFinished'>,
) {
  // The router shell only submits for the Trigger on its current card.
  const trigger = b.state.triggers.get(cmd.trigger) as Trigger;
  const record = b.state.dispositions.get(cmd.trigger) as DispositionRecord;
  const { id, at, routing: queued, ...rest } = record;
  const routing = queued as NonNullable<typeof queued>;
  // A turn may finish without a call, or after it already committed a Decision.
  if (cmd.type === 'RouterFinished') {
    const ref = trigger.threads[0] as Trigger['threads'][number];
    if (b.thread(ref).batch[0] !== id) return;
    b.thread(ref).batch.shift();
    relay(b, ref);
  }
  // A queued Trigger passed the gate.
  const admission = record.admission as Exclude<Admission, { strength: 'none' }>;
  if (record.decision || b.state.threads.get(routing.thread)?.batch[0] !== id) {
    b.reply = { type: 'ignored', reason: 'not a pending candidate' };
    return;
  }
  if (cmd.type === 'RouterDelivered') {
    relay(b, routing.thread, { trigger: id, attempt: cmd.attempt });
    return;
  }
  const disposition: Disposition = structuredClone(rest);
  if (cmd.type === 'RouterDecided' && cmd.kind === 'accept') {
    const playbook = b.state.config.playbooks.get(cmd.playbook);
    if (!playbook || !routing.candidates.includes(cmd.playbook)) {
      b.reply = { type: 'ignored', reason: 'choose a candidate playbook' };
      return;
    }
    if (cmd.note && truncateWords(cmd.note, 30) !== cmd.note) {
      b.reply = { type: 'ignored', reason: 'note exceeds 30 words' };
      return;
    }
    startTicket(b, trigger, admission, playbook, disposition, cmd);
  } else {
    const failed = cmd.type === 'RouterFinished';
    disposition.decision = dispositionDecision(
      b.decide({
        kind: failed ? 'unavailable' : 'ignore',
        triggers: [id],
        by: failed ? 'engine' : 'router',
        reason: b.scan(cmd.reason).text,
      }),
    );
  }

  dispose(b, trigger, disposition);
}
