import { describe, expect, test } from 'vitest';
import { emptyState, receiveCmd, run } from '../__tests__/fixtures.js';
import type { State } from '../core/state.js';
import type { TriggerId } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import type { ToolCall } from '../domain/tool-call.js';
import { READ_ITEMS_LIMIT, type ReadPage, type ReadScope, readTool, resolveRead } from './read.js';

/** alice starts a ticket on chat:general, then writes 25 more lines there; one line elsewhere. */
function world() {
  const long = 'L'.repeat(500);
  const commands = [
    receiveCmd('!echo hi', { id: 'chat:origin' as TriggerId }),
    ...Array.from({ length: 25 }, (_, i) =>
      receiveCmd(i === 24 ? long : `line ${i}`, { id: `chat:l${i}` as TriggerId }),
    ),
    receiveCmd('hello elsewhere', { id: 'chat:other' as TriggerId, threads: ['chat:random'] }),
    {
      type: 'WorkerReported' as const,
      ticket: 'id-1',
      report: {
        state: 'progress' as const,
        summary: 'attached',
        evidence: [{ name: 'log', kind: 'log' as const, value: 'abcdefghij' }],
      },
    },
  ];
  const { state } = run(emptyState(), commands);
  return { state, scope: scopeOf(state) };
}

function scopeOf(state: State, toolCalls: ToolCall[] = []): ReadScope {
  return {
    ticket: state.tickets.get('id-1') as Ticket,
    trigger: async (id) => state.triggers.get(id),
    thread: async (ref) => state.threads.get(ref),
    toolCall: async (id) => toolCalls.find((c) => c.id === id),
  };
}

const read = (scope: ReadScope, resource: string, more: { offset?: number; limit?: number } = {}) =>
  resolveRead(scope, { resource, ...more }) as Promise<Record<string, unknown> & ReadPage>;

describe('read: scope', () => {
  test('the own ticket, its evidence, triggers on its threads and the threads themselves', async () => {
    const { scope } = world();
    expect(JSON.parse(String((await read(scope, 'ticket/id-1')).text))).toMatchObject({
      id: 'id-1',
      stage: 'received',
      evidence: [{ name: 'log', chars: 10, read: 'ticket/id-1/evidence/log' }],
    });
    expect(await read(scope, 'ticket/id-1/evidence/log')).toMatchObject({
      text: 'abcdefghij',
      total: 10,
    });
    expect((await read(scope, 'trigger/chat:origin')).text).toMatch(/"actor"[\s\S]*\n\n!echo hi$/);
    expect(await read(scope, 'thread/chat:general')).toMatchObject({ total: 26 });
  });

  test('everything else is not found, whether it exists or not', async () => {
    const { scope } = world();
    for (const resource of [
      'ticket/id-99',
      'ticket/id-99/evidence/log',
      'ticket/id-1/evidence/nope',
      'trigger/chat:other', // exists, on a thread the ticket doesn't follow
      'trigger/chat:missing',
      'thread/chat:random', // exists, not subscribed
    ]) {
      expect(await read(scope, resource)).toMatchObject({ resource, error: 'not_found' });
    }
    expect(await read(scope, 'issue/7')).toMatchObject({ error: 'invalid' });
  });

  test('a Trigger delivered as an Input is readable even on a thread the ticket does not follow', async () => {
    const { state } = world();
    const ticket = structuredClone(state.tickets.get('id-1') as Ticket);
    ticket.inputs.push({
      id: 'in-x',
      kind: 'trigger',
      trigger: 'chat:other',
      text: 'hello elsewhere',
      at: new Date(),
      consumed: false,
    });
    expect((await read({ ...scopeOf(state), ticket }, 'trigger/chat:other')).text).toContain(
      'hello elsewhere',
    );
  });
});

describe('read: paging', () => {
  test('text pages by characters, with next', async () => {
    const { scope } = world();
    expect(await read(scope, 'ticket/id-1/evidence/log', { limit: 4 })).toEqual({
      resource: 'ticket/id-1/evidence/log',
      offset: 0,
      total: 10,
      text: 'abcd',
      next: 4,
    });
    expect(await read(scope, 'ticket/id-1/evidence/log', { offset: 8, limit: 4 })).toEqual({
      resource: 'ticket/id-1/evidence/log',
      offset: 8,
      total: 10,
      text: 'ij',
    });
  });

  test('threads page by message; without offset, the latest page', async () => {
    const { scope } = world();
    const latest = await read(scope, 'thread/chat:general');
    expect(latest).toMatchObject({ offset: 26 - READ_ITEMS_LIMIT, total: 26 });
    expect(latest.next).toBeUndefined();
    const items = latest.items as { id: string; text: string; read?: string; from: string }[];
    expect(items).toHaveLength(READ_ITEMS_LIMIT);
    expect(items.at(-1)).toMatchObject({
      id: 'chat:l24',
      read: 'trigger/chat:l24',
      from: 'Alice (human)',
    });
    expect(items.at(-1)?.text).toMatch(/… \(500 chars\)$/);

    const first = await read(scope, 'thread/chat:general', { offset: 0, limit: 2 });
    expect(first).toMatchObject({ offset: 0, next: 2, total: 26 });
    expect((first.items as { id: string }[]).map((i) => i.id)).toEqual(['chat:origin', 'chat:l0']);
  });
});

describe('read tool', () => {
  test('validates its arguments and answers in JSON', async () => {
    const { scope } = world();
    const tool = readTool((fn) => fn(scope));
    expect(
      JSON.parse((await tool.invoke({ resource: 'ticket/id-1/evidence/log' })).text),
    ).toMatchObject({
      text: 'abcdefghij',
    });
    expect((await tool.invoke({ resource: 'x', limit: -1 })).data).toMatchObject({
      error: 'invalid',
      message: 'limit must be a non-negative integer',
    });
    expect((await tool.invoke('ticket/id-1')).data).toMatchObject({ error: 'invalid' });
  });
});

describe('read: tool calls', () => {
  /** id-1 with two calls: #1 ok with a long result, #2 still running. */
  function withCalls(stored?: string) {
    const records = new Map<string, ToolCall>();
    let { state } = world();
    for (const command of [
      { type: 'ToolCallStarted' as const, ticket: 'id-1', tool: 'logs_query', args: { q: 'err' } },
      {
        type: 'ToolCallEnded' as const,
        ticket: 'id-1',
        n: 1,
        outcome: 'ok' as const,
        risk: 'read' as const,
        args: { q: 'err' },
        text: 'R'.repeat(10_000),
      },
      { type: 'ToolCallStarted' as const, ticket: 'id-1', tool: 'logs_tail', args: {} },
    ]) {
      const result = run(state, [command]);
      state = result.state;
      for (const r of result.last.changes.toolCalls) records.set(r.id, r);
    }
    const first = records.get('id-1/1') as ToolCall;
    if (stored !== undefined) records.set(first.id, { ...first, text: stored });
    return { state, scope: scopeOf(state, [...records.values()]) };
  }

  test('a whole result, paged: the call, its raw arguments, then the text', async () => {
    const { scope } = withCalls();
    const first = await read(scope, 'ticket/id-1/tool/1');
    const [header, body] = String(first.text).split('\n\n');
    expect(JSON.parse(header as string)).toMatchObject({
      n: 1,
      tool: 'logs_query',
      risk: 'read',
      outcome: 'ok',
      args: { q: 'err' },
      chars: 10_000,
    });
    expect(body).toMatch(/^R+$/);
    expect(first.next).toBe(8000);
    const rest = await read(scope, 'ticket/id-1/tool/1', { offset: 8000 });
    expect(String(rest.text)).toMatch(/^R+$/);
    expect(rest).not.toHaveProperty('next');
  });

  test('a running call shows its arguments; another ticket or number is not found', async () => {
    const { scope } = withCalls();
    expect(JSON.parse(String((await read(scope, 'ticket/id-1/tool/2')).text))).toMatchObject({
      n: 2,
      tool: 'logs_tail',
      outcome: 'running',
    });
    for (const resource of ['ticket/id-1/tool/3', 'ticket/id-9/tool/1', 'ticket/id-1/tool/0']) {
      expect(await read(scope, resource)).toMatchObject({ error: 'not_found' });
    }
  });

  test('a result cut for storage says so', async () => {
    const { scope } = withCalls('RRR');
    const page = await read(scope, 'ticket/id-1/tool/1');
    expect(String(page.text)).toMatch(
      /RRR\n\n\[The stored result ends here: 3 of 10000 characters were kept\.\]$/,
    );
  });

  test('the ticket lists its latest tool calls with read pointers', async () => {
    const { scope } = withCalls();
    expect(JSON.parse(String((await read(scope, 'ticket/id-1')).text)).toolCalls).toEqual({
      total: 2,
      latest: [
        { n: 1, tool: 'logs_query', outcome: 'ok', read: 'ticket/id-1/tool/1' },
        { n: 2, tool: 'logs_tail', outcome: 'running', read: 'ticket/id-1/tool/2' },
      ],
    });
  });
});
