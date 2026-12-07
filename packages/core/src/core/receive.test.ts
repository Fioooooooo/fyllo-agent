import { describe, expect, test } from 'vitest';
import {
  apply,
  ci,
  depbot,
  echoPlaybook,
  emptyState,
  mallory,
  T0,
  testEnv,
  trigger,
} from '../__tests__/fixtures.js';
import type { Playbook } from '../domain/playbook.js';
import type { Ticket } from '../domain/ticket.js';
import type { Trigger } from '../domain/trigger.js';
import { decide } from './decide.js';
import type { State } from './state.js';

function receive(state: State, t: Trigger, env = testEnv()) {
  const { source, receivedAt: _, ...input } = t;
  return decide(state, { type: 'Receive', source, trigger: input }, env);
}

function disposition(t: ReturnType<typeof receive>) {
  const event = t.events.find((e) => e.type === 'trigger.disposed');
  return event?.type === 'trigger.disposed' ? event.disposition : undefined;
}

describe('Receive: identity', () => {
  test.each([
    ['id from another source', trigger({ id: 'other:1' }), "must start with 'chat:'"],
    ['id without local part', trigger({ id: 'chat:' }), "must start with 'chat:'"],
    ['no threads', trigger({ threads: [] }), 'at least one thread'],
    ['thread from another source', trigger({ threads: ['gh:1'] }), "thread 'gh:1'"],
    [
      'a title that is not a string',
      trigger({ title: 7 as never }),
      'trigger.title must be a string',
    ],
    [
      'data that is not JSON',
      trigger({ data: { labels: new Set(['bug']) } }),
      'a trigger must be JSON plus Dates: trigger.data.labels is a Set',
    ],
  ])('rejects %s', (_name, t, reason) => {
    const result = receive(emptyState(), t);
    expect(result.reply).toMatchObject({
      result: 'rejected',
      reason: expect.stringContaining(reason),
    });
    expect(result.changes.triggers).toEqual([]);
  });

  test('a duplicate id is a no-op', () => {
    const t = trigger({ text: '!echo hi' });
    const state = apply(emptyState(), receive(emptyState(), t));
    const again = receive(state, t);
    expect(again.reply).toEqual({ type: 'receive', result: 'duplicate' });
    expect(again.changes).toEqual({
      toolCalls: [],
      triggers: [],
      threads: [],
      tickets: [],
      decisions: [],
      dispositions: [],
    });
    expect(again.effects).toEqual([]);
    expect(again.events).toEqual([]);
  });

  test('records the disposition in the log, keyed by the trigger id', () => {
    const t = trigger({ text: 'just chatting', addressed: null });
    const result = receive(emptyState(), t);
    expect(result.changes.dispositions).toEqual([
      {
        id: t.id,
        at: T0,
        deliveredTo: [],
        admission: { strength: 'inferred', reason: "listed human 'alice'" },
        decision: { kind: 'ignore', reason: 'no playbook matched' },
      },
    ]);
  });

  test('stores the trigger and appends it to every thread', () => {
    const t = trigger({ threads: ['chat:a', 'chat:b'], text: 'hello' });
    const result = receive(emptyState(), t);
    expect(result.reply).toEqual({ type: 'receive', result: 'accepted' });
    expect(result.changes.triggers).toEqual([{ ...t, receivedAt: T0 }]);
    expect(result.changes.threads.map((th) => [th.id, th.triggers])).toEqual([
      ['chat:a', [t.id]],
      ['chat:b', [t.id]],
    ]);
  });

  test('does not mutate the input state', () => {
    const state = apply(emptyState(), receive(emptyState(), trigger({ text: '!echo hi' })));
    const snapshot = structuredClone({ threads: [...state.threads], tickets: [...state.tickets] });
    receive(state, trigger({ text: 'more' }));
    expect({ threads: [...state.threads], tickets: [...state.tickets] }).toEqual(snapshot);
  });
});

describe('Receive: gate, match and mode', () => {
  const observe = (mode: Playbook['mode']) => emptyState([echoPlaybook({ mode })]);
  const startText = '!echo hi';

  test.each([
    // name, state, trigger, decision kind, reason contains
    ['gate none', emptyState(), trigger({ actor: mallory, text: startText }), 'ignore', 'gate:'],
    [
      'no playbook, not addressed',
      emptyState(),
      trigger({ addressed: null, text: 'hi' }),
      'ignore',
      'no playbook',
    ],
    [
      'no playbook, inferred system',
      emptyState(),
      trigger({ actor: ci, text: 'hi' }),
      'ignore',
      'no playbook',
    ],
    ['explicit start, auto', emptyState(), trigger({ text: startText }), 'accept', 'explicit'],
    [
      'explicit start, observe',
      observe('observe'),
      trigger({ text: startText }),
      'accept',
      'explicit',
    ],
    ['explicit start, off', observe('off'), trigger({ text: startText }), 'accept', 'explicit'],
    [
      'inferred start, auto',
      emptyState(),
      trigger({ addressed: null, text: startText }),
      'accept',
      'inferred',
    ],
    [
      'inferred start, observe',
      observe('observe'),
      trigger({ addressed: null, text: startText }),
      'would_accept',
      'observe',
    ],
    [
      'inferred start, off',
      observe('off'),
      trigger({ addressed: null, text: startText }),
      'ignore',
      'off',
    ],
    [
      'bot start, observe',
      observe('observe'),
      trigger({ actor: depbot, text: startText }),
      'would_accept',
      'observe',
    ],
  ] as const)('%s → %s', (_name, state, t, kind, reason) => {
    const result = receive(state, t);
    expect(result.changes.decisions).toHaveLength(1);
    expect(result.changes.decisions[0]).toMatchObject({ kind, triggers: [t.id], by: 'engine' });
    expect(result.changes.decisions[0]?.reason).toContain(reason);
    expect(disposition(result)?.decision?.kind).toBe(kind);
    expect(result.changes.tickets).toHaveLength(kind === 'accept' ? 1 : 0);
  });

  test.each([
    ['a candidate', [echoPlaybook()], 'maybe echo this', ['echo']],
    ['two starts', [echoPlaybook(), echoPlaybook({ id: 'echo2' })], '!echo hi', ['echo', 'echo2']],
    [
      'nothing, but explicit and addressed',
      [echoPlaybook(), echoPlaybook({ id: 'other', match: () => 'no' })],
      'help me',
      ['echo', 'other'],
    ],
  ])('%s waits for the router', (_name, playbooks, text, candidates) => {
    const t = trigger({ text });
    const result = receive(emptyState(playbooks), t);
    expect(result.changes.decisions).toEqual([]);
    expect(disposition(result)?.routing).toEqual({ thread: 'chat:general', candidates });
    expect(result.changes.threads[0]?.batch).toEqual([t.id]);
    expect(result.effects).toEqual([
      { kind: 'router_relay', key: 'chat:general', payload: { thread: 'chat:general' } },
    ]);
  });

  test('a second candidate on the same thread joins the batch without a new relay', () => {
    const first = receive(emptyState(), trigger({ text: 'maybe echo a' }));
    const state = apply(emptyState(), first);
    const t2 = trigger({ text: 'maybe echo b' });
    const second = receive(state, t2);
    expect(second.changes.threads[0]?.batch).toHaveLength(2);
    expect(second.effects).toEqual([]);
  });
});

describe('Receive: accept', () => {
  test('creates the ticket, subscribes it to the primary thread and queues the launch', () => {
    const t = trigger({
      text: '!echo hi\nsecond line',
      threads: ['chat:general', 'chat:other'],
      data: { k: 1 },
    });
    const result = receive(emptyState(), t);
    const ticket = result.changes.tickets[0] as Ticket;
    // ids: id-1 ticket, id-2 assignment, id-3 decision
    expect(ticket).toEqual({
      id: 'id-1',
      title: '!echo hi',
      shortName: 'echo-echo-hi-id1',
      mandate: {
        playbook: 'echo',
        playbookVersion: 1,
        strength: 'explicit',
        actor: t.actor,
        source: 'chat',
        matchedBy: 'playbook',
        scope: '!echo hi',
      },
      status: 'open',
      stage: 'received',
      origin: t.id,
      data: { k: 1 },
      threads: [{ thread: 'chat:general', kind: 'owner' }],
      channels: t.replyTo,
      assignments: [
        { id: 'id-2', session: 'worker:id-1', status: 'pending', inTurn: false, createdAt: T0 },
      ],
      inputs: [],
      reports: [],
      evidence: [],
      messages: [],
      effectFailures: [],
      toolCalls: [],
      createdAt: T0,
    });
    const general = result.changes.threads.find((th) => th.id === 'chat:general');
    expect(general?.subscriptions).toEqual([{ ticket: 'id-1', kind: 'owner' }]);
    const other = result.changes.threads.find((th) => th.id === 'chat:other');
    expect(other?.subscriptions).toEqual([]);
    expect(result.effects).toEqual([
      {
        kind: 'launch',
        key: 'id-2',
        orderKey: 'id-1:session',
        payload: { ticket: 'id-1', assignment: 'id-2' },
      },
    ]);
    expect(result.events.map((e) => e.type)).toEqual(['ticket.created', 'trigger.disposed']);
  });

  test("a Trigger's title names the ticket; a blank one falls back to the text's first line", () => {
    const titled = receive(
      emptyState(),
      trigger({ text: '!echo labeled bug', title: 'Login fails on Safari\nmore' }),
    );
    expect(titled.changes.tickets[0]).toMatchObject({
      title: 'Login fails on Safari',
      shortName: 'echo-login-fails-on-safari-id1',
      mandate: { scope: 'Login fails on Safari' },
    });
    const blank = receive(emptyState(), trigger({ text: '!echo hi', title: '  ' }));
    expect(blank.changes.tickets[0]).toMatchObject({ title: '!echo hi' });
  });

  test("posts the template acknowledgement, cut to maxWords, on the trigger's reply channels", () => {
    const playbook = echoPlaybook({
      communication: {
        ack: 'template',
        ackTemplate: (info) => `Working on ${info.title} now, back soon with the result`,
        progress: 'none',
        maxWords: 5,
      },
    });
    const t = trigger({
      text: '!echo hi',
      replyTo: [
        { source: 'chat', target: 'general' },
        { source: 'chat', target: 'log' },
      ],
    });
    const result = receive(emptyState([playbook]), t);
    const sends = result.effects.filter((e) => e.kind === 'send_message');
    expect(sends.map((e) => e.payload.message.to.target)).toEqual(['general', 'log']);
    expect(sends[0]?.payload.message.text).toBe('Working on !echo hi now,…');
    expect(sends[0]?.orderKey).toBe('id-1:chat:general');
  });
});

describe('Receive: fan-out to subscribed tickets', () => {
  function withTicket(assignmentStatus: 'pending' | 'running', inTurn = false): State {
    const state = apply(emptyState(), receive(emptyState(), trigger({ text: '!echo hi' })));
    const ticket = structuredClone(state.tickets.get('id-1') as Ticket);
    Object.assign(ticket.assignments[0] as object, { status: assignmentStatus, inTurn });
    return { ...state, tickets: new Map([[ticket.id, ticket]]) };
  }

  test('a human message on an owner thread belongs to the ticket and skips the gate', () => {
    const t = trigger({ actor: { id: 'stranger', kind: 'human' }, text: 'also on Firefox' });
    const result = receive(withTicket('running'), t, testEnv());
    expect(disposition(result)).toEqual({ deliveredTo: ['id-1'], ownedBy: 'id-1' });
    expect(result.changes.decisions).toEqual([]);
    const ticket = result.changes.tickets[0] as Ticket;
    expect(ticket.inputs).toEqual([
      {
        id: 'id-1',
        kind: 'trigger',
        trigger: t.id,
        fromHuman: true,
        text: 'also on Firefox',
        at: T0,
        assignment: 'id-2',
        consumed: false,
      },
    ]);
    expect(result.effects).toEqual([
      {
        kind: 'deliver_input',
        key: 'id-1:id-1',
        orderKey: 'id-1:session',
        payload: { ticket: 'id-1', assignment: 'id-2', input: 'id-1', mode: 'queue' },
      },
    ]);
  });

  test('steers when the worker is in a turn', () => {
    const result = receive(withTicket('running', true), trigger({ text: 'more' }));
    expect(result.effects[0]).toMatchObject({ kind: 'deliver_input', payload: { mode: 'steer' } });
  });

  test('stores but does not deliver while the assignment is pending', () => {
    const result = receive(withTicket('pending'), trigger({ text: 'more' }));
    expect((result.changes.tickets[0] as Ticket).inputs[0]?.assignment).toBeUndefined();
    expect(result.effects).toEqual([]);
  });

  test('a system message is delivered as context and still goes through the gate', () => {
    const t = trigger({ actor: ci, text: 'CI failed' });
    const result = receive(withTicket('running'), t);
    expect(disposition(result)).toMatchObject({
      deliveredTo: ['id-1'],
      admission: { strength: 'inferred' },
      decision: { kind: 'ignore', reason: 'no playbook matched' },
    });
    expect(disposition(result)?.ownedBy).toBeUndefined();
  });

  test('an ended ticket gets nothing', () => {
    const state = withTicket('running');
    const ticket = { ...(state.tickets.get('id-1') as Ticket), status: 'ended' as const };
    const result = receive(
      { ...state, tickets: new Map([[ticket.id, ticket]]) },
      trigger({ text: 'hi' }),
    );
    expect(disposition(result)?.deliveredTo).toEqual([]);
    expect(result.changes.tickets).toEqual([]);
  });
});
