import { describe, expect, test } from 'vitest';
import type { Command } from '../../src/core/commands.js';
import { decide } from '../../src/core/decide.js';
import type { State } from '../../src/core/state.js';
import type { TriggerId } from '../../src/domain/common.js';
import type { CommunicationPolicy } from '../../src/domain/playbook.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { ci, echoPlaybook, emptyState, receiveCmd, run, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ORIGIN = 'chat:origin' as TriggerId;
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const ack = (trigger: string, text = 'On it: echoing hi'): Command => ({
  type: 'WorkerAcked',
  ticket: TICKET,
  trigger: trigger as TriggerId,
  text,
});

function opened(ack: CommunicationPolicy['ack'] = 'worker', ...more: Command[]) {
  const communication: CommunicationPolicy = { ack, progress: 'none', maxWords: 5 };
  if (ack === 'template') communication.ackTemplate = () => 'On it';
  return run(emptyState([echoPlaybook({ communication })]), [
    receiveCmd('!echo hi', { id: ORIGIN }),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
    ...more,
  ]).state;
}

const replyOf = (state: State, command: Command) =>
  decide(state, command, testEnv(new Date(), 100)).reply;

describe('ack', () => {
  test('acknowledges the origin once, cut to maxWords, recorded as ackOf', () => {
    const state = opened();
    const t = decide(
      state,
      ack(ORIGIN, 'On it: I will echo hi back to you now'),
      testEnv(new Date(), 100),
    );
    expect(t.reply).toEqual({ type: 'ack', ok: true });
    expect(t.effects).toMatchObject([
      { kind: 'send_message', payload: { message: { text: 'On it: I will echo…' } } },
    ]);
    expect(t.changes.tickets[0]?.messages).toMatchObject([
      { text: 'On it: I will echo…', ackOf: ORIGIN, status: 'queued' },
    ]);

    const after = run(state, [ack(ORIGIN)]).state;
    expect(replyOf(after, ack(ORIGIN, 'Something else'))).toEqual({
      type: 'ack',
      ok: false,
      reason: 'this request was already acknowledged',
    });
  });

  test("the origin can't be acknowledged when the playbook doesn't want it, or already did", () => {
    expect(replyOf(opened('none'), ack(ORIGIN))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("doesn't acknowledge new requests"),
    });
    expect(ticketOf(opened('template')).messages[0]).toMatchObject({
      text: 'On it',
      ackOf: ORIGIN,
    });
    expect(replyOf(opened('template'), ack(ORIGIN))).toMatchObject({
      ok: false,
      reason: 'this request was already acknowledged',
    });
  });

  test('a follow-up request from a person can be acknowledged, whatever the policy', () => {
    const state = opened('none', receiveCmd('also echo bye', { id: 'chat:more' as TriggerId }));
    expect(replyOf(state, ack('chat:more', 'Will do'))).toEqual({ type: 'ack', ok: true });
  });

  test('only Triggers of this ticket, and only from people', () => {
    const state = opened(
      'worker',
      receiveCmd('build failed', { id: 'chat:ci' as TriggerId, actor: ci }),
    );
    expect(ticketOf(state).inputs.map((i) => i.trigger)).toEqual(['chat:ci']);
    expect(replyOf(state, ack('chat:ci'))).toMatchObject({
      ok: false,
      reason: 'only a request from a person is acknowledged',
    });
    expect(replyOf(state, ack('chat:elsewhere'))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('is not this ticket'),
    });
    expect(replyOf(state, ack(ORIGIN, '  '))).toMatchObject({
      ok: false,
      reason: 'text must not be empty',
    });
  });

  test('the same text as an earlier message is not posted again', () => {
    const state = opened('worker', {
      type: 'WorkerReported',
      ticket: TICKET,
      report: { state: 'blocked', summary: 's', message: 'On it' },
    });
    const t = decide(state, ack(ORIGIN, 'On it'), testEnv(new Date(), 100));
    expect(t.reply).toEqual({ type: 'ack', ok: true, alreadySent: true });
    expect(t.effects).toEqual([]);
  });

  test('an ended ticket refuses', () => {
    const state = opened('worker', {
      type: 'WorkerReported',
      ticket: TICKET,
      report: { state: 'dropped', stage: 'gave_up', summary: 's' },
    });
    expect(replyOf(state, ack(ORIGIN))).toEqual({
      type: 'ack',
      ok: false,
      reason: 'this ticket has ended',
    });
  });
});
