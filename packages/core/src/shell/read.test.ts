import { describe, expect, test } from 'vitest';
import { emptyState, receiveCmd, run } from '../__tests__/fixtures.js';
import type { State } from '../core/state.js';
import type { SourceId, ThreadRef, TriggerId } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import type { ToolCall } from '../domain/tool-call.js';
import { silentLogger } from '../spi/logger.js';
import type { PageRequest, ResourcePage, Source } from '../spi/source.js';
import {
  itemPreview,
  READ_ITEMS_LIMIT,
  type ReadPage,
  type ReadScope,
  readTool,
  resolveRead,
  resolveSourceRead,
  type SourceReadScope,
  textPage,
} from './read.js';
import { createRedactor } from './redact.js';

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

/** A Source whose refs are `<thread key>` or `<thread key>/<item>`; records every `read`. */
function readableSource(
  answer: (ref: string, page: PageRequest) => Promise<ResourcePage | null> | ResourcePage | null,
) {
  const reads: { ref: string; page: PageRequest }[] = [];
  const source: Source = {
    id: 'chat',
    kind: 'chat',
    async start() {},
    async stop() {},
    async send() {
      return { ok: true, messageId: 'm' };
    },
    threadOf: (ref) => `chat:${ref.split('/')[0]}` as ThreadRef,
    async read(ref, page) {
      reads.push({ ref, page });
      return answer(ref, page);
    },
  };
  return { source, reads };
}

function sourceScope(source: Source, threads: ThreadRef[] = ['chat:general' as ThreadRef]) {
  const redactor = createRedactor();
  redactor.add('sk-secret-value-1234', 'test');
  const scope: SourceReadScope = {
    sources: new Map<SourceId, Source>([[source.id, source]]),
    threads: async () => threads,
    redact: (v) => redactor.deep(v),
    log: silentLogger,
  };
  return scope;
}

const readSource = (scope: SourceReadScope, resource: string, more: PageRequest = {}) =>
  resolveSourceRead(scope, { resource, ...more }, new AbortController().signal) as Promise<
    Record<string, unknown> & ReadPage
  >;

describe('read through a Source', () => {
  test("a ref of the ticket's Thread is read, with the page as asked", async () => {
    const { source, reads } = readableSource((_, page) => textPage('the issue now', page));
    const scope = sourceScope(source);
    expect(await readSource(scope, 'source/chat/general', { offset: 4, limit: 5 })).toEqual({
      resource: 'source/chat/general',
      offset: 4,
      total: 13,
      text: 'issue',
      next: 9,
    });
    expect(reads).toEqual([{ ref: 'general', page: { offset: 4, limit: 5 } }]);
  });

  test('another Thread, an unknown Source, a Source without read: not found, no request', async () => {
    const { source, reads } = readableSource(() => textPage('x'));
    const scope = sourceScope(source);
    for (const resource of ['source/chat/random', 'source/chat/random/7', 'source/mail/general']) {
      expect(await readSource(scope, resource)).toMatchObject({ resource, error: 'not_found' });
    }
    const { read: _read, ...noRead } = source;
    expect(await readSource(sourceScope(noRead), 'source/chat/general')).toMatchObject({
      error: 'not_found',
    });
    const throwing = {
      ...source,
      threadOf: () => {
        throw new Error('bad ref');
      },
    };
    expect(await readSource(sourceScope(throwing), 'source/chat/general')).toMatchObject({
      error: 'not_found',
    });
    expect(reads).toEqual([]);
  });

  test('null from the Source is not found; a malformed resource is invalid', async () => {
    const { source } = readableSource(() => null);
    const scope = sourceScope(source);
    expect(await readSource(scope, 'source/chat/general/9')).toMatchObject({ error: 'not_found' });
    for (const resource of ['source/chat', 'source/chat/', 'source//general']) {
      expect(await readSource(scope, resource)).toMatchObject({ error: 'invalid' });
    }
  });

  test('a Source that throws or returns a bad page: unavailable, the message redacted', async () => {
    const failing = readableSource(() => {
      throw new Error('rate limited for sk-secret-value-1234');
    }).source;
    expect(await readSource(sourceScope(failing), 'source/chat/general')).toEqual({
      resource: 'source/chat/general',
      error: 'unavailable',
      message: "The Source 'chat' could not be read: rate limited for [REDACTED]. Try again later.",
    });
    for (const bad of [
      { text: 'x' },
      { offset: 0, total: 1 },
      { offset: 0, total: 1, items: [{}] },
    ]) {
      const { source } = readableSource(() => bad as unknown as ResourcePage);
      expect(await readSource(sourceScope(source), 'source/chat/general')).toMatchObject({
        error: 'unavailable',
        message: "The Source 'chat' returned an invalid page.",
      });
    }
  });

  test('the page is redacted, then capped: text, item count and item previews', async () => {
    const secret = 'sk-secret-value-1234';
    const long = readableSource(() => ({
      offset: 0,
      total: 30_000,
      text: `${secret}${'a'.repeat(29_980)}`,
    }));
    const page = await readSource(sourceScope(long.source), 'source/chat/general');
    expect(String(page.text).startsWith('[REDACTED]aaa')).toBe(true);
    expect(String(page.text)).toHaveLength(20_000);
    expect(page.next).toBe(20_000);

    const at = new Date('2026-01-01T00:00:00Z');
    const items = Array.from({ length: 60 }, (_, i) => ({
      id: `c${i}`,
      at,
      text: i === 0 ? `${secret} ${'b'.repeat(400)}` : `comment ${i}`,
      read: `source/chat/general/c${i}`,
      extra: 'dropped',
    }));
    const list = readableSource(() => ({ offset: 0, total: 60, items }));
    const listed = await readSource(sourceScope(list.source), 'source/chat/general/comments');
    const shown = listed.items as Record<string, unknown>[];
    expect(shown).toHaveLength(50);
    expect(listed.next).toBe(50);
    expect(shown[1]).toEqual({ id: 'c1', at, text: 'comment 1', read: 'source/chat/general/c1' });
    expect(String(shown[0]?.text)).toMatch(/^\[REDACTED\] b+… \(411 chars\)$/);
  });

  test("a preview the Source cut with itemPreview is kept as it is; a longer one isn't", async () => {
    const already = itemPreview('c'.repeat(400));
    const faked = `${'d'.repeat(350)}… (999 chars)`;
    const { source } = readableSource(() => ({
      offset: 0,
      total: 2,
      items: [{ text: already }, { text: faked }],
    }));
    const page = await readSource(sourceScope(source), 'source/chat/general');
    const [first, second] = page.items as { text: string }[];
    expect(first?.text).toBe(`${'c'.repeat(300)}… (400 chars)`);
    expect(second?.text).toBe(itemPreview(faked));
  });

  test('the read tool routes source pointers, and without Sources they are not found', async () => {
    const { source } = readableSource(() => textPage('now'));
    const scope = sourceScope(source);
    const withSource = readTool(
      async () => ({ resource: '', error: 'invalid', message: 'not here' }),
      (request, signal) => resolveSourceRead(scope, request, signal),
    );
    expect((await withSource.invoke({ resource: 'source/chat/general' })).data).toMatchObject({
      text: 'now',
    });
    const without = readTool(async () => ({ resource: '', error: 'invalid', message: 'no' }));
    expect((await without.invoke({ resource: 'source/chat/general' })).data).toMatchObject({
      error: 'not_found',
    });
  });

  test("the ticket shows each Thread's source pointer when its Source reads", async () => {
    const { state } = world();
    const scope: ReadScope = {
      ...scopeOf(state),
      sourcePointer: (t) => (t === 'chat:general' ? 'source/chat/general' : undefined),
    };
    expect(JSON.parse(String((await read(scope, 'ticket/id-1')).text)).threads).toEqual([
      {
        thread: 'chat:general',
        kind: 'owner',
        read: 'thread/chat:general',
        source: 'source/chat/general',
      },
    ]);
  });
});

describe('textPage', () => {
  test("read's defaults and limits", () => {
    const text = 'x'.repeat(25_000);
    expect(textPage(text)).toMatchObject({ offset: 0, total: 25_000, next: 8000 });
    expect(textPage(text).text).toHaveLength(8000);
    expect(textPage(text, { limit: 99_999 }).text).toHaveLength(20_000);
    expect(textPage(text, { offset: 24_000 })).toEqual({
      offset: 24_000,
      total: 25_000,
      text: 'x'.repeat(1000),
    });
    expect(textPage('', {})).toEqual({ offset: 0, total: 0, text: '' });
  });
});
