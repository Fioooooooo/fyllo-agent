import {
  allowlistGate,
  createFramework,
  type LoopRuntime,
  loopRuntime,
  PermanentError,
  type RuntimeEvent,
  type SessionSpec,
  type Ticket,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { cliSource } from './cli-source.js';
import { memoryStore } from './memory-store.js';
import { echoPlaybook } from './playbooks/echo.js';
import { type ModelStep, scriptedModel } from './scripted-model.js';

const MODEL = { provider: 'test', id: 'm' };

/** A session with one tool `lookup` (allowed) and a guard that refuses `rm`. */
function spec(key = 'worker:t1') {
  const invoked: unknown[] = [];
  let contexts = 0;
  const s: SessionSpec = {
    key,
    role: 'worker',
    system: [{ name: 'base', text: '# Base' }],
    context: async () => {
      contexts += 1;
      return [{ name: 'stage', text: `# Stage (request ${contexts})` }];
    },
    builtinTools: [],
    tools: [
      {
        name: 'lookup',
        description: 'Look up',
        inputSchema: { type: 'object' },
        async invoke(args) {
          invoked.push(args);
          return { text: `found ${JSON.stringify(args)}` };
        },
      },
      {
        name: 'rm',
        description: 'Remove',
        inputSchema: { type: 'object' },
        async invoke() {
          throw new Error('must never run');
        },
      },
    ],
    guard: async ({ tool }) =>
      tool === 'rm' ? { allow: false, reason: 'rm is not allowed' } : { allow: true },
  };
  return { spec: s, invoked, contexts: () => contexts };
}

function setup(steps: ModelStep[], options: { maxSteps?: number } = {}) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL, ...options });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((e) => events.push(e));
  const types = () =>
    events.map((e) => (e.type === 'tool.called' ? `tool:${e.tool}:${e.ok}` : e.type));
  return { model, runtime, events, types };
}

/** A promise and its resolver, to hold a model step open. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('loopRuntime', () => {
  test('a turn: model step, tool call through the guard, next step, done', async () => {
    const { model, runtime, events, types } = setup([
      { text: 'Let me look.', toolCalls: [{ name: 'lookup', args: { q: 'x' } }] },
      { text: 'Found it.', usage: { inputTokens: 30, outputTokens: 4 } },
    ]);
    const s = spec();
    const handle = await runtime.openSession(s.spec);
    await runtime.send(handle, { id: 'm1', text: 'find x' }, 'queue');
    await runtime.idle();

    expect(types()).toEqual([
      'turn.started',
      'input.consumed',
      'usage',
      'tool:lookup:true',
      'usage',
      'turn.ended',
    ]);
    expect(events.at(-1)).toEqual({
      type: 'turn.ended',
      session: 'worker:t1',
      lastText: 'Found it.',
    });
    expect(events[4]).toMatchObject({ type: 'usage', inputTokens: 30, outputTokens: 4 });
    expect(s.invoked).toEqual([{ q: 'x' }]);
    expect(s.contexts()).toBe(2); // once per model request

    const second = model.requests[1];
    expect(second?.model).toEqual(MODEL);
    expect(second?.context).toEqual([{ name: 'stage', text: '# Stage (request 2)' }]);
    expect(second?.tools.map((t) => t.name)).toEqual(['lookup', 'rm']);
    expect(second?.messages).toEqual([
      { role: 'user', text: 'find x' },
      {
        role: 'assistant',
        text: 'Let me look.',
        toolCalls: [{ id: 'call-1', name: 'lookup', args: { q: 'x' } }],
      },
      { role: 'tool', toolCallId: 'call-1', toolName: 'lookup', text: 'found {"q":"x"}' },
    ]);
  });

  test('a refused or unknown tool returns an error result to the model and never runs', async () => {
    const { model, runtime, types } = setup([
      {
        toolCalls: [
          { name: 'rm', args: {} },
          { name: 'nope', args: {} },
        ],
      },
      { text: 'ok' },
    ]);
    const handle = await runtime.openSession(spec().spec);
    await runtime.send(handle, { id: 'm1', text: 'go' }, 'queue');
    await runtime.idle();
    expect(types()).toContain('tool:rm:false');
    expect(model.requests[1]?.messages.slice(2)).toEqual([
      {
        role: 'tool',
        toolCallId: 'call-1',
        toolName: 'rm',
        text: 'Not allowed: rm is not allowed',
        isError: true,
      },
      {
        role: 'tool',
        toolCallId: 'call-2',
        toolName: 'nope',
        text: "There is no tool 'nope'.",
        isError: true,
      },
    ]);
  });

  test('a steered message joins the running turn before its next model request', async () => {
    const hold = gate();
    const { model, runtime, events } = setup([
      async () => {
        await hold.opened;
        return { toolCalls: [{ name: 'lookup', args: {} }] };
      },
      { text: 'Both handled.' },
    ]);
    const handle = await runtime.openSession(spec().spec);
    await runtime.send(handle, { id: 'm1', text: 'first' }, 'queue');
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.send(handle, { id: 'm2', text: 'also this' }, 'steer');
    hold.open();
    await runtime.idle();
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    expect(model.requests[1]?.messages.at(-1)).toEqual({ role: 'user', text: 'also this' });
    expect(
      events.filter((e) => e.type === 'input.consumed').map((e) => 'messageId' in e && e.messageId),
    ).toEqual(['m1', 'm2']);
  });

  test('a queued message waits for the next turn; sends are idempotent', async () => {
    const hold = gate();
    const { model, runtime, events } = setup([
      async () => {
        await hold.opened;
        return { text: 'one' };
      },
      { text: 'two' },
    ]);
    const handle = await runtime.openSession(spec().spec);
    await runtime.send(handle, { id: 'm1', text: 'first' }, 'queue');
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.send(handle, { id: 'm2', text: 'second' }, 'queue');
    await runtime.send(handle, { id: 'm2', text: 'second' }, 'queue');
    hold.open();
    await runtime.idle();
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(2);
    expect(model.requests[1]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  test('too many steps in one turn fail it permanently', async () => {
    const loop = { toolCalls: [{ name: 'lookup', args: {} }] };
    const { runtime, events, types } = setup([loop, loop, loop], { maxSteps: 2 });
    const handle = await runtime.openSession(spec().spec);
    await runtime.send(handle, { id: 'm1', text: 'go' }, 'queue');
    await runtime.idle();
    expect(types()).not.toContain('turn.ended');
    expect(events.at(-1)).toEqual({
      type: 'error',
      session: 'worker:t1',
      transient: false,
      message: 'the turn used 2 model steps without finishing',
    });
  });

  test('a model error fails the turn; the session takes no more messages; reopening starts fresh', async () => {
    const { model, runtime, events } = setup([{ error: 'rate limited' }, { text: 'fresh' }]);
    const s = spec();
    const handle = await runtime.openSession(s.spec);
    await runtime.send(handle, { id: 'm1', text: 'go' }, 'queue');
    await runtime.idle();
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      transient: true,
      message: 'rate limited',
    });
    await expect(runtime.send(handle, { id: 'm2', text: 'more' }, 'queue')).rejects.toThrow(
      'no open session',
    );

    await runtime.close(handle);
    await runtime.openSession(s.spec);
    await runtime.send(handle, { id: 'm3', text: 'again' }, 'queue');
    await runtime.idle();
    expect(model.requests[1]?.messages).toEqual([{ role: 'user', text: 'again' }]);
  });

  test('finish "error" is a transient failure; a PermanentError is permanent', async () => {
    const first = setup([{ text: 'partial', finish: 'error' }]);
    await first.runtime.send(
      await first.runtime.openSession(spec().spec),
      { id: 'm', text: 'go' },
      'queue',
    );
    await first.runtime.idle();
    expect(first.events.at(-1)).toMatchObject({ type: 'error', transient: true });

    const second = setup([{ error: 'bad request', transient: false }]);
    await second.runtime.send(
      await second.runtime.openSession(spec().spec),
      { id: 'm', text: 'go' },
      'queue',
    );
    await second.runtime.idle();
    expect(second.events.at(-1)).toMatchObject({
      type: 'error',
      transient: false,
      message: 'bad request',
    });
  });

  test('interrupt ends the turn without an error', async () => {
    const { runtime, events, types } = setup([{ hang: true }]);
    const handle = await runtime.openSession(spec().spec);
    await runtime.send(handle, { id: 'm1', text: 'go' }, 'queue');
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.interrupt(handle);
    await runtime.idle();
    expect(types()).toEqual(['turn.started', 'input.consumed', 'turn.ended']);
    expect(events.at(-1)).toEqual({ type: 'turn.ended', session: 'worker:t1' });
  });

  test("a tool gets the turn's signal, which interrupt aborts; an isError result stays an error", async () => {
    const { runtime, model, types } = setup([{ toolCalls: [{ name: 'wait', args: {} }] }]);
    const s = spec();
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    s.spec.tools.push(
      {
        name: 'wait',
        description: 'Wait until aborted',
        inputSchema: { type: 'object' },
        invoke: (_args, options) =>
          new Promise((resolve) => {
            started();
            options?.signal?.addEventListener('abort', () =>
              resolve({ text: 'stopped waiting', isError: true }),
            );
          }),
      },
      {
        name: 'missing',
        description: 'Reports an error result',
        inputSchema: { type: 'object' },
        invoke: async () => ({ text: 'not found', isError: true }),
      },
    );
    const handle = await runtime.openSession(s.spec);
    await runtime.send(handle, { id: 'm1', text: 'go' }, 'queue');
    await toolStarted;
    await runtime.interrupt(handle);
    await runtime.idle();
    expect(types()).toEqual([
      'turn.started',
      'input.consumed',
      'usage',
      'tool:wait:false',
      'turn.ended',
    ]);
    // The aborted turn made no further request; the next one sees the tool error.
    expect(model.requests).toHaveLength(1);
    model.script({ toolCalls: [{ name: 'missing', args: {} }] }, { text: 'ok' });
    await runtime.send(handle, { id: 'm2', text: 'again' }, 'queue');
    await runtime.idle();
    const toolMessages = (n: number) =>
      model.requests[n]?.messages.filter((m) => m.role === 'tool').map((m) => [m.text, m.isError]);
    expect(toolMessages(1)).toEqual([['stopped waiting', true]]);
    expect(toolMessages(2)).toEqual([
      ['stopped waiting', true],
      ['not found', true],
    ]);
    expect(types()).toContain('tool:missing:false');
  });

  test('the model: SessionSpec.model wins; without any, openSession is refused', async () => {
    const model = scriptedModel([{ text: 'ok' }]);
    const runtime = loopRuntime(model, { model: MODEL });
    const s = spec();
    s.spec.model = { provider: 'other', id: 'big' };
    await runtime.send(await runtime.openSession(s.spec), { id: 'm', text: 'go' }, 'queue');
    await runtime.idle();
    expect(model.requests[0]?.model).toEqual({ provider: 'other', id: 'big' });

    await expect(loopRuntime(model).openSession(spec().spec)).rejects.toBeInstanceOf(
      PermanentError,
    );
  });
});

describe('loopRuntime in the framework', () => {
  test('!echo end to end through the real loop: tool calls, report, reply, done', async () => {
    const model = scriptedModel([
      (request) => {
        const card = JSON.parse(
          request.messages[0]?.role === 'user' ? request.messages[0].text : '{}',
        );
        return {
          toolCalls: [
            {
              name: 'report',
              args: {
                state: 'ready',
                stage: 'echoed',
                summary: 'Echoed',
                message: 'hello',
                evidence: [{ name: 'echo_text', kind: 'text', value: card.trigger.text.slice(6) }],
              },
            },
          ],
        };
      },
      { text: 'Posted the echo; waiting.' },
      {
        toolCalls: [
          { name: 'report', args: { state: 'progress', stage: 'done', summary: 'Thanked' } },
        ],
      },
      { text: 'Done.' },
    ]);
    const runtime: LoopRuntime = loopRuntime(model, { model: MODEL });
    const store = memoryStore();
    const cli = cliSource();
    const fyllo = createFramework({
      store,
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [echoPlaybook],
    });
    const settle = async () => {
      for (let i = 0; i < 100; i++) {
        await fyllo.settle();
        if (!runtime.busy()) return;
        await runtime.idle();
      }
    };
    await fyllo.start();
    await cli.say('!echo hello');
    await settle();
    expect(cli.sent.map((m) => m.text)).toEqual(['hello']);
    await cli.say('thanks');
    await settle();

    const ticket = store.snapshot().tickets[0] as Ticket;
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(ticket.inputs.every((i) => i.consumed)).toBe(true);
    expect(model.remaining()).toBe(0);
    // The stage section followed the ticket from request to request.
    expect(model.requests.map((r) => r.context[0]?.text.split('\n')[0])).toEqual([
      '# Current stage: received',
      '# Current stage: echoed',
      '# Current stage: echoed',
      '# Ticket ended (done)',
    ]);
    await fyllo.stop();
  });
});
