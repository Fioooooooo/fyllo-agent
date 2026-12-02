// Tests for the createFramework shell (core), using the memory store and a stub runtime that
// records calls and plays no turns.
import {
  type AgentRuntime,
  allowlistGate,
  createFramework,
  type DomainEvent,
  type OutboundMessage,
  PermanentError,
  type Playbook,
  type RuntimeEvent,
  type SendResult,
  type SessionSpec,
  type Source,
  type SourceContext,
  type TriggerInput,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { memoryStore } from './memory-store.js';

const now = new Date('2026-12-01T09:00:00Z');

function stubRuntime(inputConsumed = false) {
  const sessions = new Map<string, SessionSpec>();
  const sent: { session: string; id: string; text: string; mode: string }[] = [];
  const closed: string[] = [];
  let handler: ((e: RuntimeEvent) => void) | undefined;
  const runtime: AgentRuntime = {
    capabilities: {
      steer: true,
      resume: false,
      builtinTools: [],
      subagents: false,
      usage: false,
      inputConsumed,
    },
    async openSession(spec) {
      sessions.set(spec.key, spec);
      return { key: spec.key };
    },
    async send(session, msg, mode) {
      sent.push({ session: session.key, id: msg.id, text: msg.text, mode });
    },
    async interrupt() {},
    async close(session) {
      closed.push(session.key);
    },
    onEvent(h) {
      handler = h;
      return {
        dispose() {
          handler = undefined;
        },
      };
    },
  };
  return { runtime, sessions, sent, closed, emit: (e: RuntimeEvent) => handler?.(e) };
}

function recordingSource(
  result: (m: OutboundMessage) => SendResult = (m) => ({ ok: true, messageId: m.id }),
) {
  const sent: OutboundMessage[] = [];
  let ctx: SourceContext | undefined;
  const source: Source = {
    id: 'cli',
    kind: 'test',
    async start(c) {
      ctx = c;
    },
    async stop() {},
    async send(m) {
      sent.push(m);
      return result(m);
    },
  };
  let n = 0;
  const say = (text: string, overrides: Partial<TriggerInput> = {}) => {
    n += 1;
    return (ctx as SourceContext).receive({
      id: `cli:${n}`,
      kind: 'message',
      threads: ['cli:main'],
      actor: { id: 'alice', kind: 'human' },
      addressed: 'direct',
      text,
      at: now,
      replyTo: [{ source: 'cli', target: 'main' }],
      ...overrides,
    });
  };
  return { source, sent, say };
}

const playbook: Playbook = {
  id: 'echo',
  version: 1,
  description: 'Echo',
  match: (t) =>
    t.text.startsWith('!echo') ? 'start' : t.text.includes('maybe') ? 'candidate' : 'no',
  mode: 'auto',
  priority: 'normal',
  instructions: 'Echo the text.',
  initialStage: 'received',
  stages: {
    received: { description: 'Read it', next: ['done'] },
    done: { description: 'Done', next: [], terminal: 'done' },
  },
  communication: {
    ack: 'template',
    ackTemplate: (t) => `On it: ${t.title}`,
    progress: 'none',
    maxWords: 20,
  },
};

function setup(
  opts: { sendResult?: (m: OutboundMessage) => SendResult; inputConsumed?: boolean } = {},
) {
  const store = memoryStore();
  const rt = stubRuntime(opts.inputConsumed);
  const src = recordingSource(opts.sendResult);
  const events: DomainEvent[] = [];
  let n = 0;
  const framework = createFramework({
    store,
    runtime: rt.runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
    playbooks: [playbook],
    observers: [
      { on: (e) => void events.push(e) },
      {
        on: () => {
          throw new Error('observer bug');
        },
      },
    ],
    clock: () => now,
    newId: () => `id-${++n}`,
  });
  return { store, rt, src, events, framework };
}

describe('createFramework', () => {
  test('refuses invalid configuration', () => {
    const bad = { ...playbook, initialStage: 'nope' };
    expect(() =>
      createFramework({
        store: memoryStore(),
        runtime: stubRuntime().runtime,
        sources: [recordingSource().source, recordingSource().source],
        gate: allowlistGate({}),
        playbooks: [bad],
      }),
    ).toThrow(/initialStage 'nope'.*\n.*source 'cli': duplicate id/s);
  });

  test('receive is idempotent and rejects foreign ids', async () => {
    const { framework, src } = setup();
    await framework.start();
    expect(await src.say('hello', { id: 'cli:x' })).toBe('accepted');
    expect(await src.say('hello', { id: 'cli:x' })).toBe('duplicate');
    await expect(src.say('hello', { id: 'other:1' })).rejects.toBeInstanceOf(PermanentError);
  });

  test('accept launches the worker: session, start, then the card; the ack goes to the source', async () => {
    const { framework, src, rt, store, events } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();

    const spec = rt.sessions.get('worker:id-1') as SessionSpec;
    expect(spec).toMatchObject({ role: 'worker', builtinTools: [] });
    expect(spec.system).toContain('Echo the text.');
    expect(spec.tools.map((t) => t.name)).toEqual(['report']);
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
    expect(events.map((e) => e.type)).toEqual(['ticket.created', 'trigger.disposed']);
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

  test('a candidate parks its router_relay until the router exists', async () => {
    const { framework, src, store } = setup();
    await framework.start();
    await src.say('maybe echo');
    await framework.settle();
    expect(store.snapshot().effects).toMatchObject([
      { kind: 'router_relay', dueAt: null, lastError: expect.stringContaining('router') },
    ]);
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
