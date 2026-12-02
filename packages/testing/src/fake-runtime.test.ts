import type { SessionSpec } from '@fyllo-agent/core';
import { expect, test } from 'vitest';
import { fakeRuntime, type Turn } from './fake-runtime.js';

const spec = (key: string, calls: string[] = []): SessionSpec => ({
  key,
  role: 'worker',
  system: [],
  context: async () => [{ name: 'stage', text: 'now' }],
  builtinTools: [],
  tools: [
    {
      name: 'echo',
      description: '',
      inputSchema: {},
      async invoke(args) {
        calls.push(String(args));
        return { text: `echo ${String(args)}` };
      },
    },
  ],
  guard: async ({ tool }) => (tool === 'echo' ? { allow: true } : { allow: false, reason: 'nope' }),
});

test('plays turns in order, through the guard, and is idempotent on message ids', async () => {
  const rt = fakeRuntime({
    scripts: [
      [
        [{ tool: 'echo', args: 'a' }, { tool: 'rm', args: '-rf' }, { text: 'done' }],
        [{ text: 'second' }],
      ],
    ],
  });
  const events: string[] = [];
  rt.onEvent((e) => events.push(e.type));
  const handle = await rt.openSession(spec('s1'));
  await rt.send(handle, { id: 'm1', text: 'hi' }, 'queue');
  await rt.send(handle, { id: 'm1', text: 'hi' }, 'queue');
  await rt.settle();
  const turn = rt.session('s1')?.turns[0];
  expect(turn?.messages.map((m) => m.id)).toEqual(['m1']);
  expect(turn?.calls.map((c) => [c.tool, c.allowed, c.result])).toEqual([
    ['echo', true, { text: 'echo a' }],
    ['rm', false, { denied: 'nope' }],
  ]);
  expect(turn?.lastText).toBe('done');
  expect(events).toEqual([
    'turn.started',
    'input.consumed',
    'tool.called',
    'tool.called',
    'turn.ended',
  ]);
  expect(rt.session('s1')?.turns).toHaveLength(1);
});

test('a shared script is copied per session', async () => {
  const shared: Turn[] = [[{ text: 'one' }], [{ text: 'two' }]];
  const rt = fakeRuntime({ scripts: [shared, shared] });
  for (const key of ['a', 'b']) {
    const handle = await rt.openSession(spec(key));
    await rt.send(handle, { id: `${key}1`, text: 'x' }, 'queue');
  }
  await rt.settle();
  expect(rt.sessions.map((s) => s.turns[0]?.lastText)).toEqual(['one', 'one']);
  expect(shared).toHaveLength(2);
});

test('a throwing turn ends the turn and is reported; a missing turn is unscripted', async () => {
  const rt = fakeRuntime({
    scripts: [
      [
        () => {
          throw new Error('bad script');
        },
      ],
    ],
  });
  const handle = await rt.openSession(spec('s'));
  await rt.send(handle, { id: '1', text: 'x' }, 'queue');
  await rt.settle();
  await rt.send(handle, { id: '2', text: 'y' }, 'queue');
  await rt.settle();
  expect(rt.scriptErrors()).toEqual(['s: Error: bad script']);
  expect(rt.unscripted()).toEqual(['s']);
  expect(rt.busy()).toBe(false);
});
