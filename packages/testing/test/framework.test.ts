// Tests for the createFramework shell (core), using the memory store and a stub runtime that
// records calls and plays no turns.
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import type { SessionSpec, Source, SourceContext } from '@fyllo-agent/core/spi';
import { describe, expect, test } from 'vitest';
import { memoryStore } from '../src/memory-store.js';
import { playbook, setup, stubRuntime } from './helpers/framework-fixtures.js';

describe('createFramework', () => {
  test('receive is idempotent', async () => {
    const { framework, src } = setup();
    await framework.start();
    expect(await src.say('hello', { id: 'cli:x' })).toBe('accepted');
    expect(await src.say('hello', { id: 'cli:x' })).toBe('duplicate');
  });

  test('accept launches the worker: session, start, then the card; the ack goes to the source', async () => {
    const { framework, src, rt, store, events } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();

    const spec = rt.sessions.get('worker:id-1') as SessionSpec;
    expect(spec).toMatchObject({ role: 'worker' });
    expect(spec.system.map((s) => s.name)).toEqual(['base', 'playbook']);
    expect(spec.system[1]?.text).toContain('Echo the text.');
    expect((await spec.context()).map((s) => s.name)).toEqual(['stage', 'policy']);
    expect((await spec.context())[0]?.text).toContain('# Current stage: received');
    expect(spec.tools.map((t) => t.name)).toEqual([
      'report',
      'ack',
      'handback',
      'read',
      'follow_thread',
      'unfollow_thread',
    ]);
    expect(await spec.guard({ session: spec.key, tool: 'report', args: {} })).toEqual({
      allow: true,
    });
    expect(await spec.guard({ session: spec.key, tool: 'shell', args: {} })).toMatchObject({
      allow: false,
    });

    expect(rt.sent).toHaveLength(1);
    expect(rt.sent[0]).toMatchObject({ session: 'worker:id-1', id: 'card:id-2', mode: 'queue' });
    expect(JSON.parse(rt.sent[0]?.text as string)).toMatchObject({
      ticket: { id: 'id-1', playbook: 'echo', stage: 'received' },
      trigger: { id: 'cli:1', text: '!echo hi' },
    });
    expect(store.snapshot().tickets[0]?.assignments[0]).toMatchObject({
      status: 'running',
      inTurn: true,
    });
    expect(src.sent.map((m) => m.text)).toEqual(['On it: !echo hi']);
    expect(store.snapshot().effects).toEqual([]);
    // The refused 'shell' call is in the tool call ledger.
    expect(events.map((e) => e.type)).toEqual([
      'ticket.created',
      'trigger.disposed',
      'tool.called',
    ]);
    expect(store.snapshot().tickets[0]?.toolCalls).toMatchObject([
      { n: 1, tool: 'shell', outcome: 'unavailable' },
    ]);
  });

  test('the report tool submits WorkerReported and answers the worker', async () => {
    const { framework, src, rt, store } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    const report = (rt.sessions.get('worker:id-1') as SessionSpec).tools[0];

    expect((await report?.invoke({ state: 'nope' }))?.text).toMatch(
      /^Report refused: state must be/,
    );
    expect((await report?.invoke({ state: 'progress', summary: 's', stage: 'x' }))?.text).toBe(
      "Report refused: cannot move from stage 'received' to 'x'. Allowed next stages: done.",
    );
    expect(
      (await report?.invoke({ state: 'ready', summary: 's', stage: 'done', message: 'hi' }))?.text,
    ).toBe('Report accepted. Stage: done. Ticket: ended.');
    await framework.settle();
    expect(store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(src.sent.map((m) => m.text)).toEqual(['On it: !echo hi', 'hi']);

    // The session closes when the turn ends.
    expect(rt.closed).toEqual([]);
    rt.emit({ type: 'turn.ended', session: 'worker:id-1' });
    await framework.settle();
    expect(rt.closed).toEqual(['worker:id-1']);
  });

  test('runtime events become commands; follow-ups are delivered to the worker', async () => {
    const { framework, src, rt, store } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    rt.emit({ type: 'turn.ended', session: 'worker:id-1', lastText: 'waiting' });
    await framework.settle();
    expect(store.snapshot().tickets[0]).toMatchObject({ lastTurnText: 'waiting' });

    await src.say('another thing');
    await framework.settle();
    const input = store.snapshot().tickets[0]?.inputs[0];
    expect(rt.sent.at(-1)).toMatchObject({ session: 'worker:id-1', id: input?.id, mode: 'queue' });
    expect(JSON.parse(rt.sent.at(-1)?.text as string)).toMatchObject({
      input: { kind: 'trigger', from: 'alice (human)', text: 'another thing' },
    });

    // Without the inputConsumed capability, turn end consumes delivered inputs.
    rt.emit({ type: 'turn.started', session: 'worker:id-1' });
    rt.emit({ type: 'turn.ended', session: 'worker:id-1' });
    await framework.settle();
    expect(store.snapshot().tickets[0]?.inputs[0]?.consumed).toBe(true);
  });

  test('a failed card retries on the same session before queued Inputs', async () => {
    let opened = 0;
    const { framework, src, rt, store, advance } = setup({
      onOpen: async () => {
        opened++;
      },
    });
    const send = rt.runtime.send;
    const attempts: string[] = [];
    rt.runtime.send = async (session, msg, mode) => {
      attempts.push(msg.id);
      if (attempts.length === 1) throw new Error('offline');
      await send(session, msg, mode);
    };
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    await src.say('waiting');
    await framework.settle();
    expect(rt.sent).toEqual([]);
    advance(1000);
    await framework.settle();
    expect(opened).toBe(1);
    expect(attempts).toEqual([
      'card:id-2',
      'card:id-2',
      store.snapshot().tickets[0]?.inputs[0]?.id,
    ]);
    expect(rt.sent).toHaveLength(2);
    await framework.stop();
  });

  test('turn end counts successful sends only, even inside send', async () => {
    const { framework, src, rt, store, advance } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    await src.say('delivered');
    await framework.settle();
    let failed = false;
    rt.runtime.send = async ({ key: session }) => {
      if (failed) rt.emit({ type: 'turn.started', session });
      rt.emit({ type: 'turn.ended', session });
      if (!failed) {
        failed = true;
        throw new Error('offline');
      }
    };
    await src.say('retry me');
    await src.say('queued');
    await framework.settle();
    const consumed = () => store.snapshot().tickets[0]?.inputs.map((i) => i.consumed);
    expect(consumed()).toEqual([true, false, false]);
    advance(1000);
    await framework.settle();
    expect(consumed()).toEqual([true, true, true]);
    await framework.stop();
  });

  test('an idle worker with unread input relaunches without another trigger', async () => {
    const { framework, src, rt, advance } = setup({ inputConsumed: true });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    await src.say('unread');
    await framework.settle();
    rt.emit({ type: 'turn.ended', session: 'worker:id-1' });
    await framework.stop();
    const send = rt.runtime.send;
    let failedCard = '';
    rt.runtime.send = async (_, msg) => {
      failedCard = msg.text;
      throw new Error('offline');
    };
    await framework.start();
    await framework.settle();
    expect(JSON.parse(failedCard).recovery).toContain('while you were waiting');
    rt.runtime.send = send;
    advance(1000);
    await framework.settle();
    expect(rt.sent.slice(2)).toMatchObject([
      { text: failedCard },
      { text: expect.stringContaining('unread') },
    ]);
    await framework.stop();
  });

  test('the router retries once after 120s, then records unavailable', async () => {
    const { framework, src, store, rt, advance } = setup();
    await framework.start();
    await src.say('maybe echo');
    await src.say('#next', { threads: ['cli:next'] });
    await framework.settle();
    expect(rt.sent).toHaveLength(1);
    const stale = rt.sessions.get('router:1')?.tools[0];
    advance(120_000);
    await framework.settle();
    expect(rt.sent[1]?.id).toBe('candidate:cli:1:2');
    expect(
      await stale?.invoke({ decisions: [{ kind: 'ignore', triggerId: 'cli:1', reason: 'late' }] }),
    ).toMatchObject({ isError: true });
    advance(120_000);
    await framework.settle();
    expect((await framework.disposition('cli:1'))?.decision?.kind).toBe('unavailable');
    expect(rt.sent[2]?.id).toBe('candidate:cli:2:1');
    rt.emit({ type: 'turn.ended', session: rt.sent[2]?.session as string });
    await framework.settle();
    expect(store.snapshot().effects).toEqual([]);
    expect(await framework.decisions()).toHaveLength(2);
    await framework.stop();
  });

  test('a failed send is parked; later messages to the same channel still go', async () => {
    let calls = 0;
    const { framework, src, rt, store } = setup({
      sendResult: () =>
        ++calls === 1
          ? { ok: false, retry: false, reason: 'too long' }
          : { ok: true, messageId: `m${calls}` },
    });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    const report = (rt.sessions.get('worker:id-1') as SessionSpec).tools[0];
    await report?.invoke({ state: 'blocked', summary: 's', message: 'stuck' });
    await framework.settle();
    expect(store.snapshot().effects.map((e) => [e.kind, e.dueAt, e.lastError])).toEqual([
      ['send_message', null, 'PermanentError: too long'],
    ]);
    expect(calls).toBe(2);
  });
});

describe('disposition log', () => {
  test('disposition, decisions (newest first) and trigger answer what happened', async () => {
    const { framework, src, advance } = setup();
    await framework.start();
    await src.say('!echo hi', { id: 'cli:started' });
    await src.say('hello?', { id: 'cli:owned' });
    advance(1000);
    await src.say('stranger', {
      id: 'cli:gated',
      threads: ['cli:other'],
      actor: { id: 'eve', kind: 'human' },
    });
    await framework.settle();
    expect(await framework.disposition('cli:started')).toMatchObject({
      decision: { kind: 'accept', playbook: 'echo', ticket: 'id-1' },
    });
    expect(await framework.disposition('cli:owned')).toMatchObject({
      deliveredTo: ['id-1'],
      ownedBy: 'id-1',
    });
    expect(await framework.disposition('cli:gated')).toMatchObject({
      admission: { strength: 'none' },
      decision: { kind: 'ignore' },
    });
    expect(await framework.disposition('cli:nope')).toBeUndefined();

    const all = await framework.decisions();
    expect(all.map((d) => [d.kind, d.triggers])).toEqual([
      ['ignore', ['cli:gated']],
      ['accept', ['cli:started']],
    ]);
    expect((await framework.decisions({ playbook: 'echo' })).map((d) => d.ticket)).toEqual([
      'id-1',
    ]);
    expect(await framework.trigger('cli:started')).toMatchObject({
      id: 'cli:started',
      source: 'cli',
      text: '!echo hi',
    });
    expect(await framework.trigger('cli:nope')).toBeUndefined();
    await framework.stop();
  });
});

describe('source state', () => {
  test('ctx.state is durable per Source and survives a restart', async () => {
    const store = memoryStore();
    const contexts: SourceContext[] = [];
    const source = (id: string): Source => ({
      id,
      kind: 'test',
      async start(ctx) {
        contexts.push(ctx);
      },
      async stop() {},
      async send(m) {
        return { ok: true, messageId: m.id };
      },
    });
    const make = () =>
      createFramework({
        store,
        runtime: stubRuntime().runtime,
        sources: [source('a'), source('b')],
        gate: allowlistGate({}),
        playbooks: [playbook],
      });
    const first = make();
    await first.start();
    const [a, b] = contexts as [SourceContext, SourceContext];
    await a.state.set('cursor', { at: new Date('2026-12-01T09:00:00Z') });
    expect(await b.state.get('cursor')).toBeUndefined();
    await first.stop();

    const second = make();
    await second.start();
    const again = contexts[2] as SourceContext;
    expect(await again.state.get('cursor')).toEqual({ at: new Date('2026-12-01T09:00:00Z') });
    await again.state.delete('cursor');
    expect(await again.state.get('cursor')).toBeUndefined();
    await second.stop();
  });
});
