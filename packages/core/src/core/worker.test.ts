import { describe, expect, test } from 'vitest';
import { apply, ci, echoPlaybook, emptyState, testEnv, trigger } from '../__tests__/fixtures.js';
import type { Playbook } from '../domain/playbook.js';
import type { ReportInput, Ticket } from '../domain/ticket.js';
import { activityOf } from './activity.js';
import type { Command } from './commands.js';
import { decide } from './decide.js';
import type { Env, State, Transition } from './state.js';

/** Runs commands in order, applying each transition. Returns the final state and the last transition. */
function run(state: State, commands: Command[], env: Env = testEnv()) {
  let last: Transition | undefined;
  for (const command of commands) {
    last = decide(state, command, env);
    state = apply(state, last);
  }
  return { state, last: last as Transition };
}

function receiveCmd(text: string, overrides = {}): Command {
  const { source, receivedAt: _, ...t } = trigger({ text, ...overrides });
  return { type: 'Receive', source, trigger: t };
}

// After setup: ticket id-1, assignment id-2, running and in its first turn.
const TICKET = 'id-1';
function started(playbooks: Playbook[] = [echoPlaybook()]) {
  const env = testEnv();
  const { state } = run(
    emptyState(playbooks),
    [receiveCmd('!echo hi'), { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' }],
    env,
  );
  return { state, env };
}

const report = (r: Partial<ReportInput>): Command => ({
  type: 'WorkerReported',
  ticket: TICKET,
  report: { state: 'progress', summary: 's', ...r },
});

const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;

describe('assignment and turns', () => {
  test('AssignmentStarted runs the assignment and delivers inputs that arrived while pending', () => {
    const env = testEnv();
    const { state, last } = run(
      emptyState(),
      [
        receiveCmd('!echo hi'),
        receiveCmd('and also this'),
        { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
      ],
      env,
    );
    const ticket = ticketOf(state);
    expect(ticket.assignments[0]).toMatchObject({ status: 'running', inTurn: true });
    expect(ticket.inputs[0]?.assignment).toBe('id-2');
    expect(last.effects).toEqual([
      {
        kind: 'deliver_input',
        key: `${TICKET}:${ticket.inputs[0]?.id}`,
        payload: { ticket: TICKET, assignment: 'id-2', input: ticket.inputs[0]?.id, mode: 'steer' },
      },
    ]);
  });

  test('starting twice is ignored', () => {
    const { state, env } = started();
    const { last } = run(
      state,
      [{ type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' }],
      env,
    );
    expect(last.reply).toMatchObject({ type: 'ignored' });
    expect(last.changes.tickets).toEqual([]);
  });

  test('TurnEnded makes the ticket idle and keeps the last text', () => {
    const { state, env } = started();
    expect(activityOf(ticketOf(state))).toBe('working');
    const after = run(
      state,
      [{ type: 'TurnEnded', ticket: TICKET, lastText: 'thinking…', consumeDelivered: false }],
      env,
    ).state;
    expect(activityOf(ticketOf(after))).toBe('idle');
    expect(ticketOf(after).lastTurnText).toBe('thinking…');
  });

  test('consumeDelivered marks delivered inputs consumed; InputConsumed marks one', () => {
    const { state, env } = started();
    const a = run(state, [receiveCmd('one'), receiveCmd('two')], env).state;
    const [one, two] = ticketOf(a).inputs;
    const b = run(
      a,
      [{ type: 'InputConsumed', ticket: TICKET, input: one?.id as string }],
      env,
    ).state;
    expect(ticketOf(b).inputs.map((i) => i.consumed)).toEqual([true, false]);
    const c = run(b, [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: true }], env).state;
    expect(ticketOf(c).inputs.map((i) => i.consumed)).toEqual([true, true]);
    expect(two?.consumed).toBe(false); // earlier snapshots are untouched
  });
});

describe('WorkerReported', () => {
  test.each([
    [
      'unknown stage',
      { stage: 'nope' },
      "cannot move from stage 'received' to 'nope'",
      { allowedStages: ['echoed', 'gave_up'] },
    ],
    [
      'skipping a stage',
      { stage: 'done' },
      "cannot move from stage 'received' to 'done'",
      { allowedStages: ['echoed', 'gave_up'] },
    ],
    [
      'missing evidence',
      { stage: 'echoed' },
      "stage 'echoed' requires evidence: echo_text",
      { missingEvidence: ['echo_text'] },
    ],
  ] as const)('refuses %s and changes nothing', (_name, r, reason, extra) => {
    const { state, env } = started();
    const { last } = run(state, [report(r)], env);
    expect(last.reply).toEqual({ type: 'report', ok: false, reason, ...extra });
    expect(last.changes.tickets).toEqual([]);
    expect(last.effects).toEqual([]);
  });

  test('accepts a valid transition, stores the report and evidence, emits the stage event', () => {
    const { state, env } = started();
    const { state: after, last } = run(
      state,
      [report({ stage: 'echoed', evidence: [{ name: 'echo_text', kind: 'text', value: 'hi' }] })],
      env,
    );
    const ticket = ticketOf(after);
    expect(last.reply).toEqual({ type: 'report', ok: true, stage: 'echoed', status: 'open' });
    expect(ticket.stage).toBe('echoed');
    expect(ticket.reports).toHaveLength(1);
    expect(ticket.reports[0]).toMatchObject({ assignment: 'id-2', stageBefore: 'received' });
    expect(ticket.evidence).toMatchObject([
      { name: 'echo_text', value: 'hi', report: ticket.reports[0]?.id },
    ]);
    expect(last.events).toMatchObject([{ type: 'ticket.stage', from: 'received', to: 'echoed' }]);
    // state 'progress' with progress: 'none' posts nothing
    expect(last.effects).toEqual([]);
  });

  test('evidence attached earlier counts', () => {
    const { state, env } = started();
    const { last } = run(
      state,
      [
        report({ evidence: [{ name: 'echo_text', kind: 'text', value: 'hi' }] }),
        report({ stage: 'echoed' }),
      ],
      env,
    );
    expect(last.reply).toMatchObject({ ok: true, stage: 'echoed' });
  });

  test.each([
    ['progress', {}, false],
    ['progress with a question', { question: 'Which one?' }, true],
    ['ready', { state: 'ready' }, true],
    ['blocked', { state: 'blocked' }, true],
    ['failed', { state: 'failed' }, true],
  ] as const)('message on %s: posted = %s', (_name, r, posted) => {
    const { state, env } = started();
    const { last } = run(state, [report({ message: 'Hello there', ...r })], env);
    const sends = last.effects.filter((e) => e.kind === 'send_message');
    expect(sends).toHaveLength(posted ? 1 : 0);
  });

  test("progress: 'stage' posts on a stage change, message then question, cut to maxWords", () => {
    const playbook = echoPlaybook({
      communication: { ack: 'none', progress: 'stage', maxWords: 4 },
    });
    const { state, env } = started([playbook]);
    const { last } = run(
      state,
      [
        report({
          stage: 'echoed',
          evidence: [{ name: 'echo_text', kind: 'text', value: 'x' }],
          message: 'Echoed it.',
          question: 'Anything else today?',
        }),
      ],
      env,
    );
    const sends = last.effects.filter((e) => e.kind === 'send_message');
    expect(sends.map((e) => e.payload.message.text)).toEqual(['Echoed it.\n\nAnything else…']);
    expect(sends[0]).toMatchObject({ orderKey: `${TICKET}:chat:general` });
  });

  test('a terminal stage ends the ticket; the session closes when the turn ends', () => {
    const { state, env } = started();
    const evidence = [{ name: 'echo_text', kind: 'text' as const, value: 'hi' }];
    const ended = run(
      state,
      [report({ stage: 'echoed', evidence }), report({ stage: 'done' })],
      env,
    );
    const ticket = ticketOf(ended.state);
    expect(ended.last.reply).toEqual({ type: 'report', ok: true, stage: 'done', status: 'ended' });
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(ticket.assignments[0]).toMatchObject({
      status: 'ended',
      endReason: 'ticket_ended',
      inTurn: true,
    });
    expect(ended.last.events.map((e) => e.type)).toEqual(['ticket.stage', 'ticket.ended']);
    expect(ended.last.effects).toEqual([]);
    expect(activityOf(ticket)).toBeNull();

    const closed = run(
      ended.state,
      [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: false }],
      env,
    );
    expect(closed.last.effects).toEqual([
      {
        kind: 'close_session',
        key: `worker:${TICKET}`,
        payload: { ticket: TICKET, session: `worker:${TICKET}` },
      },
    ]);
    expect(ticketOf(closed.state).assignments[0]?.inTurn).toBe(false);
  });

  test('a dropped report ends the ticket as dropped; closes at once when not in a turn', () => {
    const { state, env } = started();
    const idle = run(
      state,
      [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: false }],
      env,
    ).state;
    const { state: after, last } = run(idle, [report({ state: 'dropped' })], env);
    expect(ticketOf(after)).toMatchObject({
      status: 'ended',
      outcome: 'dropped',
      stage: 'received',
    });
    expect(last.effects.map((e) => e.kind)).toEqual(['close_session']);
  });

  test('reports on an ended ticket are refused', () => {
    const { state, env } = started();
    const ended = run(state, [report({ state: 'dropped' })], env).state;
    const { last } = run(ended, [report({ summary: 'again' })], env);
    expect(last.reply).toMatchObject({ ok: false, reason: expect.stringContaining('ended') });
  });
});

describe('activity', () => {
  test.each([
    ['ready → review', { state: 'ready' }, 'needs_person/review'],
    ['question → answer', { question: 'Which?' }, 'needs_person/answer'],
    ['blocked → blocked', { state: 'blocked' }, 'needs_person/blocked'],
    ['progress → working', {}, 'working'],
  ] as const)('%s', (_name, r, activity) => {
    const { state, env } = started();
    const after = run(state, [report(r)], env).state;
    expect(activityOf(ticketOf(after))).toBe(activity);
  });

  test("a person's reply after the report clears needs_person", () => {
    const { state } = started();
    const later = testEnv(new Date('2026-12-01T10:00:00Z'));
    const asked = run(state, [report({ question: 'Which?' })], testEnv()).state;
    const answered = run(asked, [receiveCmd('this one')], later).state;
    expect(activityOf(ticketOf(answered))).toBe('working');
    const system = run(asked, [receiveCmd('CI done', { actor: ci })], later).state;
    expect(activityOf(ticketOf(system))).toBe('needs_person/answer');
  });

  test('pending assignment → queued', () => {
    const { state } = run(emptyState(), [receiveCmd('!echo hi')]);
    expect(activityOf(ticketOf(state))).toBe('queued');
  });
});
