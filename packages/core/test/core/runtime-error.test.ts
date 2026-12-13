import { describe, expect, test } from 'vitest';
import type { Command } from '../../src/core/commands.js';
import { RUNTIME_FAILURE_MESSAGE } from '../../src/core/runtime-error.js';
import type { State } from '../../src/core/state.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { emptyState, receiveCmd, run, T0, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const at = (ms: number) => new Date(T0.getTime() + ms);
const error = (transient: boolean, message = 'overloaded'): Command => ({
  type: 'RuntimeError',
  ticket: TICKET,
  transient,
  message,
});

/** Ticket id-1 with assignment id-2 running, plus a shared env with later ids. */
function running() {
  const env = testEnv(T0, 100);
  const { state } = run(emptyState(), [
    receiveCmd('!echo hi'),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
  ]);
  return { state, env };
}

/** Starts the ticket's pending assignment, as the launch effect would. */
function start(state: State, env = testEnv(T0, 200)): State {
  const pending = ticketOf(state).assignments.find((a) => a.status === 'pending');
  return run(
    state,
    [{ type: 'AssignmentStarted', ticket: TICKET, assignment: pending?.id as string }],
    env,
  ).state;
}

describe('RuntimeError', () => {
  test('a transient error retries in a fresh session after 10 s, with a note', () => {
    const { state: s0, env } = running();
    const { state, last } = run(s0, [error(true)], env);
    const ticket = ticketOf(state);
    expect(ticket.assignments).toMatchObject([
      { id: 'id-2', status: 'ended', endReason: 'retry', error: 'overloaded', inTurn: false },
      { id: 'id-101', status: 'pending' },
    ]);
    expect(last.effects).toEqual([
      {
        kind: 'close_session',
        key: 'worker:id-1',
        orderKey: 'id-1:session',
        payload: { ticket: TICKET, session: 'worker:id-1' },
      },
      {
        kind: 'launch',
        key: 'id-101',
        orderKey: 'id-1:session',
        notBefore: at(10_000),
        payload: { ticket: TICKET, assignment: 'id-101' },
      },
    ]);
    expect(ticket.inputs.at(-1)?.text).toContain('Your previous session failed: overloaded');
  });

  test('the second retry waits 20 s; one more transient error fails the ticket', () => {
    const { state: s0, env } = running();
    let { state } = run(s0, [error(true)], env);
    state = start(state, testEnv(T0, 200));
    const second = run(state, [error(true)], testEnv(T0, 300));
    expect(second.last.effects.find((e) => e.kind === 'launch')?.notBefore).toEqual(at(20_000));
    state = start(second.state, testEnv(T0, 400));
    const third = run(state, [error(true, 'still overloaded')], testEnv(T0, 500));
    const ticket = ticketOf(third.state);
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'failed' });
    expect(ticket.assignments.map((a) => a.endReason)).toEqual(['retry', 'retry', 'ticket_ended']);
    expect(ticket.assignments.at(-1)?.error).toBe('still overloaded');
    expect(ticket.messages.at(-1)?.text).toBe(RUNTIME_FAILURE_MESSAGE);
    expect(third.last.effects.map((e) => e.kind)).toEqual(['send_message', 'close_session']);
    expect(third.last.events.map((e) => e.type)).toEqual(['ticket.ended']);
  });

  test('a permanent error fails the ticket at once', () => {
    const { state: s0, env } = running();
    const { state } = run(s0, [error(false, 'invalid API key')], env);
    expect(ticketOf(state)).toMatchObject({ status: 'ended', outcome: 'failed' });
    expect(ticketOf(state).assignments).toHaveLength(1);
  });

  test('an error without a running assignment is ignored', () => {
    const { state } = run(emptyState(), [receiveCmd('!echo hi')]);
    expect(run(state, [error(true)]).last.reply).toEqual({
      type: 'ignored',
      reason: 'no running assignment',
    });
  });
});
