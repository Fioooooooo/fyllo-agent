import { describe, expect, test } from 'vitest';
import { activityOf } from '../../src/core/activity.js';
import type { Command } from '../../src/core/commands.js';
import { decide } from '../../src/core/decide.js';
import type { State } from '../../src/core/state.js';
import type { TriggerId } from '../../src/domain/common.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { depbot, emptyState, receiveCmd, run, testEnv } from '../helpers/fixtures.js';

const ORIGIN = 'chat:origin' as TriggerId;
const handback = (trigger: string, ticket = 'id-1', reason = 'not about echoing'): Command => ({
  type: 'HandedBack',
  ticket,
  trigger: trigger as TriggerId,
  reason,
});
const say = (text: string, id: string, more = {}) =>
  receiveCmd(text, { id: id as TriggerId, ...more });

/** Ticket id-1 owns chat:general, with a running assignment. */
const opened = (...more: Command[]) =>
  run(emptyState(), [
    say('!echo hi', ORIGIN),
    { type: 'AssignmentStarted', ticket: 'id-1', assignment: 'id-2' },
    ...more,
  ]).state;

const ticketOf = (state: State, id = 'id-1') => state.tickets.get(id) as Ticket;
const step = (state: State, command: Command) => {
  const t = decide(state, command, testEnv(new Date('2026-12-01T10:00:00Z'), 100));
  return { t, disposition: t.changes.dispositions[0] };
};

describe('handback', () => {
  test('a request the owner hands back goes through Match and starts its own ticket', () => {
    const state = opened(say('!echo something else', 'chat:m2'));
    expect(state.dispositions.get('chat:m2')?.ownedBy).toBe('id-1');

    const { t, disposition } = step(state, handback('chat:m2'));
    expect(t.reply).toEqual({
      type: 'handback',
      ok: true,
      result: 'It started ticket id-101 (playbook echo).',
    });
    expect(disposition).toMatchObject({
      id: 'chat:m2',
      deliveredTo: ['id-1'],
      handedBackBy: ['id-1'],
      admission: { strength: 'explicit' },
      decision: { kind: 'accept', ticket: 'id-101' },
    });
    expect(disposition?.ownedBy).toBeUndefined();
    const input = t.changes.tickets.find((x) => x.id === 'id-1')?.inputs[0];
    expect(input).toMatchObject({
      trigger: 'chat:m2',
      consumed: true,
      handedBack: { reason: 'not about echoing' },
    });
    expect(t.changes.tickets.find((x) => x.id === 'id-101')).toMatchObject({
      origin: 'chat:m2',
      threads: [{ thread: 'chat:general', kind: 'owner' }],
    });
    expect(t.events.map((e) => e.type)).toEqual(['ticket.created', 'trigger.disposed']);
  });

  test('a message nothing matches waits for the router', () => {
    const state = opened(say('what is the weather?', 'chat:m2'));
    const { t, disposition } = step(state, handback('chat:m2'));
    expect(t.reply).toMatchObject({ ok: true, result: 'It waits for the router to decide.' });
    expect(disposition?.routing).toEqual({ thread: 'chat:general', candidates: ['echo'] });
    expect(t.effects).toMatchObject([{ kind: 'router_relay', key: 'chat:general' }]);
  });

  test('with two owners on the thread, a handed-back message passes to the other one', () => {
    // id-1 hands back "!echo two", which starts id-101 on the same thread.
    let state = opened(say('!echo two', 'chat:m2'));
    state = run(state, [handback('chat:m2')], testEnv(new Date(), 100)).state;
    state = run(state, [say('hello', 'chat:m3')], testEnv(new Date(), 200)).state;
    expect(state.dispositions.get('chat:m3')).toMatchObject({
      deliveredTo: ['id-1', 'id-101'],
      ownedBy: 'id-1',
    });

    const first = step(state, handback('chat:m3'));
    expect(first.t.reply).toMatchObject({ ok: true, result: 'It now belongs to ticket id-101.' });
    expect(first.disposition).toMatchObject({ ownedBy: 'id-101', handedBackBy: ['id-1'] });
    expect(first.t.effects).toEqual([]);

    state = run(state, [handback('chat:m3')], testEnv(new Date(), 300)).state;
    const second = step(state, handback('chat:m3', 'id-101'));
    expect(second.disposition).toMatchObject({ handedBackBy: ['id-1', 'id-101'] });
    expect(second.disposition?.ownedBy).toBeUndefined();
    expect(second.disposition?.routing).toBeDefined();
  });

  test('a delivered message the ticket never owned is only recorded', () => {
    const state = opened(say('bumped a dependency', 'chat:bot', { actor: depbot }));
    const before = state.dispositions.get('chat:bot');
    expect(before?.ownedBy).toBeUndefined();
    const { t, disposition } = step(state, handback('chat:bot'));
    expect(t.reply).toMatchObject({
      ok: true,
      result: expect.stringContaining('nothing else changes'),
    });
    expect(disposition).toEqual({ ...before, handedBackBy: ['id-1'] });
    expect(t.effects).toEqual([]);
  });

  test('refusals', () => {
    const state = opened(say('hello', 'chat:m2'));
    const reason = (command: Command) => {
      const reply = step(state, command).t.reply;
      return reply?.type === 'handback' && !reply.ok ? reply.reason : reply;
    };
    expect(reason(handback(ORIGIN))).toMatch(/own request; .*report state 'dropped'/);
    expect(reason(handback('chat:nope'))).toBe(
      "trigger 'chat:nope' is not an Input of this ticket",
    );
    expect(reason(handback('chat:m2', 'id-1', ' '))).toBe('reason must not be empty');
    const again = run(state, [handback('chat:m2')], testEnv(new Date(), 100)).state;
    expect(step(again, handback('chat:m2')).t.reply).toMatchObject({
      ok: false,
      reason: 'it was already handed back',
    });
  });

  test("a handed-back message doesn't count as the person answering", () => {
    let state = opened({
      type: 'WorkerReported',
      ticket: 'id-1',
      report: {
        state: 'ready',
        stage: 'echoed',
        summary: 's',
        evidence: [{ name: 'echo_text', kind: 'text', value: 'hi' }],
      },
    });
    const later = testEnv(new Date('2026-12-01T10:00:00Z'), 100);
    state = run(state, [say('!echo another thing', 'chat:m2')], later).state;
    expect(activityOf(ticketOf(state))).not.toBe('needs_person/review'); // answered…
    state = run(state, [handback('chat:m2')], testEnv(new Date(), 200)).state;
    expect(activityOf(ticketOf(state))).toBe('needs_person/review'); // …until handed back
  });
});
