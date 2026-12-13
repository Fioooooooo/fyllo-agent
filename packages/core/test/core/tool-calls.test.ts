import { describe, expect, test } from 'vitest';
import type { Command } from '../../src/core/commands.js';
import type { State } from '../../src/core/state.js';
import type { Ticket } from '../../src/domain/ticket.js';
import { TOOL_TEXT_STORED_MAX } from '../../src/domain/tool-call.js';
import { emptyState, receiveCmd, run, T0, testEnv } from '../helpers/fixtures.js';

const TICKET = 'id-1';
const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const at = (ms: number) => new Date(T0.getTime() + ms);

/** Ticket id-1 with assignment id-2 running. */
function running(): State {
  return run(emptyState(), [
    receiveCmd('!echo hi'),
    { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
  ]).state;
}

const started = (tool: string, args: unknown = {}): Command => ({
  type: 'ToolCallStarted',
  ticket: TICKET,
  tool,
  args,
});

describe('the tool call ledger', () => {
  test('a started call gets the next number, a running entry and a record of its raw arguments', () => {
    let { state, last } = run(running(), [started('issue_read', { issue: '7' })], testEnv(at(5)));
    expect(last.reply).toEqual({ type: 'tool_call', n: 1 });
    expect(ticketOf(state).toolCalls).toEqual([
      { n: 1, tool: 'issue_read', outcome: 'running', at: at(5) },
    ]);
    expect(last.changes.toolCalls).toEqual([
      { id: 'id-1/1', ticket: TICKET, n: 1, tool: 'issue_read', args: { issue: '7' } },
    ]);
    expect(last.events).toEqual([]);

    ({ state, last } = run(state, [started('issue_close')]));
    expect(last.reply).toEqual({ type: 'tool_call', n: 2 });
    expect(ticketOf(state).toolCalls.map((e) => e.n)).toEqual([1, 2]);
  });

  test('an ended call: outcome, risk, duration, length, the full record and an event', () => {
    const { state: s1 } = run(running(), [started('issue_read', { issue: 7 })], testEnv(at(5)));
    const { state, last } = run(
      s1,
      [
        {
          type: 'ToolCallEnded',
          ticket: TICKET,
          n: 1,
          outcome: 'ok',
          risk: 'read',
          args: { issue: 7 },
          text: 'issue #7: crashes',
          data: { labels: ['bug'] },
        },
      ],
      testEnv(at(305)),
    );
    expect(ticketOf(state).toolCalls).toEqual([
      {
        n: 1,
        tool: 'issue_read',
        outcome: 'ok',
        risk: 'read',
        at: at(5),
        durationMs: 300,
        chars: 17,
      },
    ]);
    expect(last.changes.toolCalls).toEqual([
      {
        id: 'id-1/1',
        ticket: TICKET,
        n: 1,
        tool: 'issue_read',
        args: { issue: 7 },
        text: 'issue #7: crashes',
        data: { labels: ['bug'] },
      },
    ]);
    expect(last.events).toEqual([
      {
        type: 'tool.called',
        ticket: TICKET,
        n: 1,
        tool: 'issue_read',
        risk: 'read',
        outcome: 'ok',
        durationMs: 300,
      },
    ]);
  });

  test('an invalid call keeps its issues; no risk was computed', () => {
    const { state, last } = run(running(), [
      started('issue_read', { issue: 'x' }),
      {
        type: 'ToolCallEnded',
        ticket: TICKET,
        n: 1,
        outcome: 'invalid',
        args: { issue: 'x' },
        issues: [{ message: 'expected a number', path: 'issue' }],
        text: 'Invalid arguments …',
      },
    ]);
    expect(ticketOf(state).toolCalls[0]).not.toHaveProperty('risk');
    expect(ticketOf(state).toolCalls[0]?.outcome).toBe('invalid');
    expect(last.changes.toolCalls[0]?.issues).toEqual([
      { message: 'expected a number', path: 'issue' },
    ]);
  });

  test('the stored text is cut at TOOL_TEXT_STORED_MAX; the entry keeps the full length', () => {
    const text = 'x'.repeat(TOOL_TEXT_STORED_MAX + 10);
    const { state, last } = run(running(), [
      started('big'),
      { type: 'ToolCallEnded', ticket: TICKET, n: 1, outcome: 'ok', args: {}, text },
    ]);
    expect(ticketOf(state).toolCalls[0]?.chars).toBe(TOOL_TEXT_STORED_MAX + 10);
    expect(last.changes.toolCalls[0]?.text).toHaveLength(TOOL_TEXT_STORED_MAX);
  });

  test('a call that already ended, or never started, is not changed', () => {
    const ended: Command = {
      type: 'ToolCallEnded',
      ticket: TICKET,
      n: 1,
      outcome: 'ok',
      args: {},
      text: 'first',
    };
    const { state } = run(running(), [started('t'), ended]);
    const again = run(state, [{ ...ended, outcome: 'failed', text: 'second' }]);
    expect(again.last.reply).toEqual({ type: 'ignored', reason: 'tool call 1 is already ok' });
    expect(again.last.changes.tickets).toEqual([]);
    expect(again.last.changes.toolCalls).toEqual([]);
    expect(run(state, [{ ...ended, n: 9 }]).last.reply).toEqual({
      type: 'ignored',
      reason: 'no tool call 9 on this ticket',
    });
    const elsewhere: Command = { type: 'ToolCallStarted', ticket: 'nope', tool: 't', args: {} };
    expect(run(state, [elsewhere]).last.reply).toMatchObject({
      type: 'ignored',
    });
  });

  test('calls are recorded on an ended ticket too: the ledger is the audit trail', () => {
    const { state } = run(running(), [
      {
        type: 'WorkerReported',
        ticket: TICKET,
        report: { state: 'dropped', stage: 'gave_up', summary: 'nothing to echo' },
      },
      started('issue_read'),
    ]);
    expect(ticketOf(state).status).toBe('ended');
    expect(ticketOf(state).toolCalls).toMatchObject([{ n: 1, outcome: 'running' }]);
  });
});

describe('recovery and the ledger', () => {
  test('calls still running become interrupted, and the recovery note names them', () => {
    const { state: s1 } = run(running(), [
      started('issue_read'),
      { type: 'ToolCallEnded', ticket: TICKET, n: 1, outcome: 'ok', args: {}, text: 'ok' },
      started('github_open_pr', { title: 'Fix' }),
    ]);
    const { state, last } = run(s1, [{ type: 'Recover', ticket: TICKET }], testEnv(at(10), 100));
    expect(ticketOf(state).toolCalls.map((e) => e.outcome)).toEqual(['ok', 'interrupted']);
    expect(last.events).toContainEqual({
      type: 'tool.called',
      ticket: TICKET,
      n: 2,
      tool: 'github_open_pr',
      outcome: 'interrupted',
    });
    const note = ticketOf(state).inputs.find((i) => i.kind === 'recovery')?.text ?? '';
    expect(note).toContain(
      'These tool calls were running when the host stopped. They may or may not have taken effect; check before calling them again:\n- #2 github_open_pr (arguments: read ticket/id-1/tool/2)',
    );
    expect(note).not.toContain('#1 issue_read');

    // The old process can no longer end it.
    const late = run(state, [
      { type: 'ToolCallEnded', ticket: TICKET, n: 2, outcome: 'ok', args: {}, text: 'opened' },
    ]);
    expect(late.last.reply).toEqual({
      type: 'ignored',
      reason: 'tool call 2 is already interrupted',
    });
  });

  test('without running calls, the note says nothing about tool calls', () => {
    const { state } = run(running(), [{ type: 'Recover', ticket: TICKET }], testEnv(at(10), 100));
    const note = ticketOf(state).inputs.find((i) => i.kind === 'recovery')?.text ?? '';
    expect(note).not.toContain('tool calls');
  });
});
