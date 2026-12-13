import { describe, expect, test } from 'vitest';
import type { Command } from '../../src/core/commands.js';
import type { State } from '../../src/core/state.js';
import type { ReportInput, Ticket } from '../../src/domain/ticket.js';
import { echoPlaybook, emptyState, receiveCmd, run, T0, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const at = (ms: number) => new Date(T0.getTime() + ms);
const report = (r: Partial<ReportInput>): Command => ({
  type: 'WorkerReported',
  ticket: TICKET,
  report: { state: 'blocked', summary: 's', ...r },
});

/** Ticket id-1 with a running assignment; the echo playbook acks with a template. */
function opened(maxWords = 20) {
  const playbook = echoPlaybook({
    communication: { ack: 'template', ackTemplate: () => 'On it', progress: 'none', maxWords },
  });
  return run(emptyState([playbook]), [
    receiveCmd('!echo hi'),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
  ]).state;
}

describe('message ledger', () => {
  test('every queued message is recorded on the ticket with its effect id', () => {
    const state = opened();
    const [ack] = ticketOf(state).messages;
    expect(ack).toEqual({
      id: 'id-4',
      to: { source: 'chat', target: 'general' },
      text: 'On it',
      status: 'queued',
      queuedAt: T0,
      ackOf: ticketOf(state).origin, // the ack template acknowledges the origin
    });
  });

  test('MessageSent marks it sent; repeating it changes nothing', () => {
    let { state } = run(
      opened(),
      [{ type: 'MessageSent', ticket: TICKET, message: 'id-4', sourceMessageId: 'chat-77' }],
      testEnv(at(5)),
    );
    expect(ticketOf(state).messages[0]).toMatchObject({
      status: 'sent',
      sentAt: at(5),
      sourceMessageId: 'chat-77',
    });
    const again = run(state, [
      { type: 'MessageSent', ticket: TICKET, message: 'id-4', sourceMessageId: 'chat-77' },
    ]);
    expect(again.last.changes.tickets).toEqual([]);
    state = again.state;
    const unknown = run(state, [
      { type: 'MessageSent', ticket: TICKET, message: 'nope', sourceMessageId: 'x' },
    ]);
    expect(unknown.last.reply).toMatchObject({ type: 'ignored' });
  });

  test('a parked message is marked failed, even after the ticket ended', () => {
    let { state } = run(opened(), [report({ state: 'dropped', stage: 'gave_up' })]);
    expect(ticketOf(state).status).toBe('ended');
    ({ state } = run(state, [
      {
        type: 'EffectFailed',
        ticket: TICKET,
        effect: { kind: 'send_message', key: 'id-4' },
        error: 'PermanentError: gone',
        permanent: true,
      },
    ]));
    expect(ticketOf(state).messages[0]?.status).toBe('failed');
    expect(ticketOf(state).effectFailures).toEqual([]); // ended: no Attention
  });
});

describe('report rule 6: a message is not posted twice', () => {
  test('the same text again is accepted but not posted; the reply says so', () => {
    let { state } = run(opened(), [report({ message: 'Stuck on the build' })]);
    expect(ticketOf(state).messages.map((m) => m.text)).toEqual(['On it', 'Stuck on the build']);
    const again = run(state, [report({ message: '  Stuck on   the build ' })]);
    expect(again.last.reply).toMatchObject({ type: 'report', ok: true, alreadySent: true });
    expect(again.last.effects).toEqual([]);
    state = again.state;
    expect(ticketOf(state).reports).toHaveLength(2);
    expect(ticketOf(state).messages).toHaveLength(2);
  });

  test('a text that only matches after the maxWords cut counts as the same', () => {
    const { state } = run(opened(3), [report({ message: 'one two three four' })]);
    const again = run(state, [report({ message: 'one two three five' })]);
    expect(again.last.reply).toMatchObject({ alreadySent: true });
  });

  test('a failed message may be posted again; a different text is posted', () => {
    let { state } = run(opened(), [report({ message: 'Stuck' })]);
    ({ state } = run(state, [
      {
        type: 'EffectFailed',
        ticket: TICKET,
        effect: { kind: 'send_message', key: ticketOf(state).messages[1]?.id as string },
        error: 'x',
        permanent: true,
      },
    ]));
    const retry = run(state, [report({ message: 'Stuck' })]);
    expect(retry.last.effects).toHaveLength(1);
    expect(retry.last.reply).not.toHaveProperty('alreadySent');
    const other = run(retry.state, [report({ message: 'Still stuck' })]);
    expect(other.last.effects).toHaveLength(1);
  });
});
