import type { TicketId } from '../domain/common.js';
import type { Disposition } from '../domain/events.js';
import type { Admission } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import { shortNameFor } from '../domain/short-name.js';
import { type Input, type Ticket, ticketInfo } from '../domain/ticket.js';
import type { Trigger } from '../domain/trigger.js';
import { documentProblem } from '../spi/codec.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { sessionOrderKey } from './effects.js';
import { titleFrom } from './text.js';
import { addAssignment, queueLaunch, wakeIfWaiting } from './worker.js';
import { queuePrepare } from './workspace.js';

type Receive = Extract<Command, { type: 'Receive' }>;

/**
 * Receive → Thread → fan-out → Gate → Match → accept / route / ignore.
 * See design 04 "End-to-end flow", steps 1–6.
 */
export function receive(b: TransitionBuilder, { source, trigger: input }: Receive): void {
  const problem = invalidTrigger(source, input);
  if (problem) {
    b.reply = { type: 'receive', result: 'rejected', reason: problem };
    return;
  }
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
  const owners = new Set<TicketId>();
  for (const ref of trigger.threads) {
    for (const sub of b.thread(ref).subscriptions) {
      const ticket = b.peekTicket(sub.ticket);
      if (ticket?.status !== 'open') continue;
      if (!disposition.deliveredTo.includes(ticket.id)) {
        deliverTrigger(b, ticket.id, trigger);
        disposition.deliveredTo.push(ticket.id);
      }
      if (sub.kind === 'owner') owners.add(ticket.id);
    }
  }
  const owner = trigger.actor.kind === 'human' ? [...owners][0] : undefined;
  if (owner) {
    disposition.ownedBy = owner;
  } else {
    admitAndRoute(b, trigger, disposition);
  }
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

  // 4. Match.
  const playbooks = [...b.state.config.playbooks.values()];
  const starts: Playbook[] = [];
  const candidates: Playbook[] = [];
  for (const playbook of playbooks) {
    const match = playbook.match(trigger, admission);
    if (match === 'start') starts.push(playbook);
    else if (match === 'candidate') candidates.push(playbook);
  }

  // 5. Route.
  if (starts.length === 1) {
    startTicket(b, trigger, admission, starts[0] as Playbook, disposition);
  } else if (starts.length > 1 || candidates.length > 0) {
    queueForRouter(b, trigger, [...starts, ...candidates], disposition);
  } else if (admission.strength === 'explicit' && trigger.addressed) {
    queueForRouter(b, trigger, playbooks, disposition);
  } else {
    decideIgnore(b, trigger, disposition, 'no playbook matched');
  }
}

function invalidTrigger(source: string, t: Receive['trigger']): string | undefined {
  const prefix = `${source}:`;
  if (!t.id.startsWith(prefix) || t.id.length === prefix.length) {
    return `trigger id '${t.id}' must start with '${prefix}'`;
  }
  if (t.threads.length === 0) return 'a trigger needs at least one thread';
  const foreign = t.threads.find((ref) => !ref.startsWith(prefix));
  if (foreign) return `thread '${foreign}' must start with '${prefix}'`;
  if (t.title !== undefined && typeof t.title !== 'string') return 'trigger.title must be a string';
  const problem = documentProblem(t);
  if (problem) return `a trigger must be JSON plus Dates: ${problem.replace(/^\$/, 'trigger')}`;
  return undefined;
}

function deliverTrigger(b: TransitionBuilder, ticketId: TicketId, trigger: Trigger): void {
  const ticket = b.ticket(ticketId) as Ticket;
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
  wakeIfWaiting(b, ticket);
  const running = ticket.assignments.find((a) => a.status === 'running');
  if (running) {
    // Inputs for a pending Assignment are delivered when it starts.
    input.assignment = running.id;
    b.effect({
      kind: 'deliver_input',
      key: `${ticket.id}:${input.id}`,
      orderKey: sessionOrderKey(ticket.id),
      payload: {
        ticket: ticket.id,
        assignment: running.id,
        input: input.id,
        mode: running.inTurn ? 'steer' : 'queue',
      },
    });
  }
}

function startTicket(
  b: TransitionBuilder,
  trigger: Trigger,
  admission: Exclude<Admission, { strength: 'none' }>,
  playbook: Playbook,
  disposition: Disposition,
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
    disposition.decision = { kind: decision.kind, reason: decision.reason, playbook: playbook.id };
    return;
  }

  const id = b.env.newId();
  const title = titleFrom(trigger.title?.trim() ? trigger.title : trigger.text);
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
      matchedBy: 'playbook',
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
  b.addTicket(ticket);
  const assignment = addAssignment(b, ticket);
  b.thread(primary).subscriptions.push({ ticket: id, kind: 'owner' });

  const decision = b.decide({
    kind: 'accept',
    triggers: [trigger.id],
    by: 'engine',
    playbook: playbook.id,
    ticket: id,
    reason: `playbook '${playbook.id}' matched (${admission.strength})`,
  });
  disposition.decision = {
    kind: decision.kind,
    reason: decision.reason,
    playbook: playbook.id,
    ticket: id,
  };

  const { communication } = playbook;
  if (communication.ack === 'template' && communication.ackTemplate) {
    b.sendToTicket(
      ticket,
      communication.ackTemplate(ticketInfo(ticket)),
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
    b.effect({ kind: 'router_relay', key: primary, payload: { thread: primary } });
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
  disposition.decision = { kind: decision.kind, reason };
}

export function dispose(b: TransitionBuilder, trigger: Trigger, disposition: Disposition): void {
  b.disposition({ id: trigger.id, at: trigger.receivedAt, ...structuredClone(disposition) });
  b.event({ type: 'trigger.disposed', trigger: trigger.id, disposition });
}
