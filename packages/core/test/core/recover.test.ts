import { describe, expect, test } from 'vitest';
import { activityOf } from '../../src/core/activity.js';
import type { Command } from '../../src/core/commands.js';
import { recoveryNote } from '../../src/core/recover.js';
import type { State } from '../../src/core/state.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { echoPlaybook, emptyState, receiveCmd, run, T0, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const at = (ms: number) => new Date(T0.getTime() + ms);
const recover: Command = { type: 'Recover', ticket: TICKET };

/** Ticket id-1 with assignment id-2 running and in its first turn; an ack template message. */
function running() {
  const playbook = echoPlaybook({
    communication: { ack: 'template', ackTemplate: () => 'On it', progress: 'none', maxWords: 20 },
  });
  return run(emptyState([playbook]), [
    receiveCmd('!echo hi'),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
  ]).state;
}

describe('Recover', () => {
  test('mid-turn: the assignment ends with host_restart and a new one launches now', () => {
    const { state, last } = run(running(), [recover], testEnv(at(10)));
    const ticket = ticketOf(state);
    expect(ticket.assignments).toMatchObject([
      { id: 'id-2', status: 'ended', endReason: 'host_restart', endedAt: at(10), inTurn: false },
      { id: 'id-1', status: 'pending', inTurn: false, session: 'worker:id-1' },
    ]);
    expect(ticket.assignments[1]).not.toHaveProperty('waitsForInput');
    expect(ticket.inputs).toMatchObject([{ kind: 'recovery', consumed: false }]);
    expect(ticket.inputs[0]?.text).toContain('The host restarted during your turn.');
    expect(last.effects).toEqual([
      {
        kind: 'launch',
        key: 'id-1',
        orderKey: `${TICKET}:session`,
        payload: { ticket: TICKET, assignment: 'id-1' },
      },
    ]);
  });

  test('inputs the old session never consumed are delivered again, after the recovery note', () => {
    const env = testEnv(at(1), 100); // ids after the ones running() used
    let { state } = run(running(), [receiveCmd('also this')], env);
    expect(ticketOf(state).inputs).toMatchObject([{ text: 'also this', assignment: 'id-2' }]);
    ({ state } = run(state, [recover], env));
    expect(ticketOf(state).inputs[0]).not.toHaveProperty('assignment');
    const next = ticketOf(state).assignments[1]?.id as string;
    const { last } = run(
      state,
      [{ type: 'AssignmentStarted', ticket: TICKET, assignment: next }],
      env,
    );
    const kinds = last.effects.map((e) =>
      e.kind === 'deliver_input'
        ? ticketOf(state).inputs.find((i) => i.id === e.payload.input)?.kind
        : e.kind,
    );
    expect(kinds).toEqual(['recovery', 'trigger']);
  });

  test('idle: the new assignment waits for the next input; the ticket stays idle', () => {
    let { state } = run(running(), [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: true }]);
    const recovered = run(state, [recover], testEnv(at(5)));
    state = recovered.state;
    expect(recovered.last.effects).toEqual([]);
    expect(ticketOf(state).assignments[1]).toMatchObject({
      status: 'pending',
      waitsForInput: true,
    });
    expect(ticketOf(state).inputs[0]?.text).toContain('The host restarted while you were waiting.');
    expect(activityOf(ticketOf(state))).toBe('idle');

    // A person writes: now it launches, and the note comes before the message.
    const woken = run(state, [receiveCmd('any news?')], testEnv(at(6)));
    expect(woken.last.effects).toMatchObject([{ kind: 'launch' }]);
    expect(ticketOf(woken.state).assignments[1]).not.toHaveProperty('waitsForInput');
    expect(activityOf(ticketOf(woken.state))).toBe('queued');
  });

  test('nothing to recover: a pending assignment keeps its launch; ended tickets are left', () => {
    const fresh = run(emptyState(), [receiveCmd('!echo hi')]).state;
    expect(run(fresh, [recover]).last.reply).toEqual({
      type: 'ignored',
      reason: 'no running assignment to recover',
    });
    const ended = run(running(), [
      {
        type: 'WorkerReported',
        ticket: TICKET,
        report: { state: 'dropped', stage: 'gave_up', summary: 's' },
      },
    ]).state;
    expect(run(ended, [recover]).last.changes.tickets).toEqual([]);
  });
});

describe('recoveryNote', () => {
  test('names the last report and the messages people already have, not failed ones', () => {
    const { state } = run(running(), [
      {
        type: 'WorkerReported',
        ticket: TICKET,
        report: {
          state: 'ready',
          stage: 'echoed',
          summary: 'Echoed it',
          message: 'hi',
          evidence: [{ name: 'echo_text', kind: 'text', value: 'hi' }],
        },
      },
      receiveCmd('thanks'),
    ]);
    const ticket = structuredClone(ticketOf(state));
    (ticket.messages[0] as Ticket['messages'][number]).status = 'sent';
    ticket.messages.push({
      ...(ticket.messages[1] as Ticket['messages'][number]),
      id: 'x',
      text: 'lost',
      status: 'failed',
    });
    expect(recoveryNote(ticket, 'turn')).toBe(
      [
        'The host restarted during your turn. This is a new session; your earlier conversation is gone.',
        'Check your workspace, git state and the external systems before repeating any outside action.',
        '',
        'Your last report: state ready, stage echoed. Summary: Echoed it',
        '',
        'People have already been sent these messages. Do not send them again:',
        '- to chat:general: "On it"',
        '- to chat:general: "hi"',
        '',
        '1 message(s) you had not read yet follow this note.',
      ].join('\n'),
    );
  });

  test('before any report, and after a runtime error', () => {
    const note = recoveryNote(ticketOf(running()), { error: 'model overloaded' });
    expect(note).toContain('Your previous session failed: model overloaded');
    expect(note).toContain('You have not reported yet. The ticket is in stage received.');
  });
});
