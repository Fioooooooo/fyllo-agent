import { describe, expect, test } from 'vitest';
import { activityOf } from '../../src/core/activity.js';
import type { Command } from '../../src/core/commands.js';
import type { State } from '../../src/core/state.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { emptyState, receiveCmd, run, T0, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const at = (ms: number) => new Date(T0.getTime() + ms);

const failed = (key: string, permanent: boolean, error = 'down'): Command => ({
  type: 'EffectFailed',
  ticket: TICKET,
  effect: { kind: 'send_message', key },
  error,
  permanent,
});

function opened() {
  return run(emptyState(), [
    receiveCmd('!echo hi'),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
  ]).state;
}

describe('EffectFailed / EffectRecovered', () => {
  test('a failure is recorded on the ticket and makes it blocked', () => {
    const { state } = run(opened(), [failed('m1', true, 'PermanentError: gone')], testEnv(at(5)));
    expect(ticketOf(state).effectFailures).toEqual([
      {
        kind: 'send_message',
        key: 'm1',
        error: 'PermanentError: gone',
        permanent: true,
        at: at(5),
      },
    ]);
    expect(activityOf(ticketOf(state))).toBe('needs_person/blocked');
  });

  test('a newer failure of the same effect replaces the older record', () => {
    let { state } = run(opened(), [failed('m1', false, 'e1')], testEnv(at(1)));
    ({ state } = run(state, [failed('m1', true, 'e2')], testEnv(at(2))));
    expect(ticketOf(state).effectFailures).toMatchObject([{ key: 'm1', error: 'e2', at: at(2) }]);
  });

  test('a failure comes before a question: the person may not have seen it', () => {
    const { state } = run(opened(), [
      {
        type: 'WorkerReported',
        ticket: TICKET,
        report: { state: 'progress', summary: 's', question: 'Which repo?' },
      },
      failed('m1', true),
    ]);
    expect(activityOf(ticketOf(state))).toBe('needs_person/blocked');
  });

  test('recovery resolves it; the ticket is no longer blocked', () => {
    let { state } = run(opened(), [failed('m1', false)], testEnv(at(1)));
    const recovered = run(
      state,
      [{ type: 'EffectRecovered', ticket: TICKET, effect: { kind: 'send_message', key: 'm1' } }],
      testEnv(at(2)),
    );
    state = recovered.state;
    expect(ticketOf(state).effectFailures[0]?.resolvedAt).toEqual(at(2));
    expect(activityOf(ticketOf(state))).toBe('working');
  });

  test('a person writing after the failure clears the attention', () => {
    let { state } = run(opened(), [failed('m1', true)], testEnv(at(1)));
    ({ state } = run(state, [receiveCmd('any news?')], testEnv(at(2))));
    expect(activityOf(ticketOf(state))).toBe('working');
  });

  test('recovering an effect without a failure, or failing on an ended ticket, is ignored', () => {
    const state = opened();
    const r = run(state, [
      { type: 'EffectRecovered', ticket: TICKET, effect: { kind: 'send_message', key: 'nope' } },
    ]);
    expect(r.last.reply).toEqual({
      type: 'ignored',
      reason: 'no unresolved failure for this effect',
    });
    expect(r.last.changes.tickets).toEqual([]);
    const missing = run(state, [{ ...failed('m1', true), ticket: 'nope' } as Command]);
    expect(missing.last.reply).toEqual({ type: 'ignored', reason: 'no such ticket' });
  });
});
