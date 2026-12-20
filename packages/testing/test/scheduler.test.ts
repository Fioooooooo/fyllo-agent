import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { expect, test, vi } from 'vitest';
import { fakeWorkspace, memoryStore } from '../src/index.js';
import { playbook, recordingSource, stubRuntime } from './helpers/framework-fixtures.js';

function scheduled(workspace?: ReturnType<typeof fakeWorkspace>) {
  const store = memoryStore();
  const rt = stubRuntime();
  const src = recordingSource();
  const framework = createFramework({
    store,
    runtime: rt.runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
    playbooks: [workspace ? { ...playbook, workspace: workspace.kind } : playbook],
    workspaces: workspace ? [workspace] : [],
    scheduler: { slots: 1 },
  });
  const start = (name: string) => src.say(`!echo ${name}`, { threads: [`cli:${name}`] });
  return { framework, store, src, rt, start };
}

test('launches and idle wakes share a FIFO slot; turn end and runtime error free it', async () => {
  const { framework, rt, src, start } = scheduled();
  await framework.start();
  await start('a');
  await start('b');
  await framework.settle();
  expect(rt.sent).toHaveLength(1);
  const a = rt.sent[0]?.session as string;
  rt.emit({ type: 'turn.ended', session: a });
  await framework.settle();
  const b = rt.sent[1]?.session as string;
  expect(rt.sent[1]?.text).toContain('!echo b');
  await src.say('wake a', { threads: ['cli:a'] });
  await start('c');
  await framework.settle();
  expect(rt.sent).toHaveLength(2);
  rt.emit({ type: 'error', session: b, message: 'offline', transient: true });
  await framework.settle();
  expect(rt.sent[2]).toMatchObject({ session: a, mode: 'queue' });
  expect(rt.sent).toHaveLength(3);
  rt.emit({ type: 'turn.started', session: a });
  rt.emit({ type: 'turn.ended', session: a });
  await framework.settle();
  expect(rt.sent[3]?.text).toContain('!echo c');
  await framework.stop();
});

test('blocked launches cannot starve a steer, outbox, router or deadline', async () => {
  vi.useFakeTimers();
  const { framework, rt, src, start } = scheduled();
  try {
    await framework.start();
    await start('a');
    for (let n = 0; n < 10; n++) await start(String(n));
    await src.say('steer a', { threads: ['cli:a'] });
    await src.say('maybe first');
    await src.say('maybe second', { threads: ['cli:other'] });
    await framework.settle();
    expect(src.sent).toHaveLength(11);
    expect(rt.sent.filter((m) => m.session.startsWith('worker:'))).toMatchObject([
      { mode: 'queue' },
      { mode: 'steer' },
    ]);
    const cards = () => rt.sent.filter((m) => m.session.startsWith('router:'));
    expect(cards()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cards()[1]?.text).toContain('maybe first');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cards()[2]?.text).toContain('maybe second');
  } finally {
    await framework.stop();
    vi.useRealTimers();
  }
});

test('a failed prepare frees the slot; successful prepare reserves it through launch', async () => {
  const workspace = fakeWorkspace({
    failPrepare: (ticket) => (ticket.title.includes('fail') ? new Error('offline') : undefined),
  });
  const { framework, rt, store, start } = scheduled(workspace);
  await framework.start();
  await Promise.all(['fail', 'a', 'b'].map(start));
  await framework.settle();
  const [failed, a] = store.snapshot().tickets;
  expect(workspace.calls.map((c) => c.ticket)).toEqual([failed?.id, a?.id, a?.id]);
  expect(rt.sent).toHaveLength(1);
  expect(rt.sent[0]?.text).toContain('!echo a');
  await framework.stop();
});

test('a failed card send frees the slot; a failed steer leaves its turn running', async () => {
  const { framework, rt, src, start } = scheduled();
  const send = vi.spyOn(rt.runtime, 'send').mockRejectedValueOnce(new Error('card failed'));
  await framework.start();
  await start('a');
  await start('b');
  await framework.settle();
  expect(rt.sent[0]?.text).toContain('!echo b');
  send.mockRejectedValueOnce(new Error('steer failed'));
  await src.say('steer b', { threads: ['cli:b'] });
  await start('c');
  await framework.settle();
  expect(send).toHaveBeenCalledTimes(3);
  expect(rt.sent).toHaveLength(1);
  await framework.stop();
});
