import { activityOf, allowlistGate, createFramework, loopRuntime } from '@fyllo-agent/core';
import { expect, test, vi } from 'vitest';
import { createHarness, fakeWorkspace, memoryStore, scriptedModel } from '../src/index.js';
import { playbook, recordingSource, stubRuntime } from './helpers/framework-fixtures.js';
import { deferred, MODEL } from './helpers/run-fixtures.js';

test('maxTurns spans worker wakeups and leaves a blocked Ticket, not another launch', async () => {
  const h = await createHarness({
    playbooks: [{ ...playbook, limits: { maxTurns: 2 } }],
    scripts: [[[], []]],
  });
  await h.say('!echo');
  await h.say('again');
  await h.say('do not restart');
  const ticket = h.store.snapshot().tickets[0];
  if (!ticket) throw new Error('missing ticket');
  expect(ticket.turns).toBe(2);
  expect(activityOf(ticket)).toBe('needs_person/blocked');
  expect(ticket.assignments).toMatchObject([
    { status: 'ended', endReason: 'limit_exceeded', limit: 'maxTurns' },
  ]);
  expect(h.runtime.sessions[0]?.closed).toBe(true);
  await h.stop();
});

test('retry uses the remaining turn and a terminal report on that turn wins', async () => {
  const h = await createHarness({
    playbooks: [{ ...playbook, limits: { maxTurns: 2 } }],
    scripts: [
      [[{ error: 'offline', transient: true }]],
      [[{ tool: 'report', args: { state: 'ready', stage: 'done', summary: 'finished' } }]],
    ],
  });
  await h.say('!echo');
  h.advance(10_000);
  await h.settle();
  expect(h.store.snapshot().tickets[0]).toMatchObject({
    turns: 2,
    outcome: 'done',
    assignments: [{ endReason: 'retry' }, { endReason: 'ticket_ended' }],
  });
  await h.stop();
});

test('a crash in the last turn does not reset maxTurns', async () => {
  const h = await createHarness({
    playbooks: [{ ...playbook, limits: { maxTurns: 1 } }],
    scripts: [[[{ until: new Promise(() => {}) }]]],
  });
  await h.cli.say('!echo');
  await vi.waitFor(() => expect(h.store.snapshot().tickets[0]?.turns).toBe(1));
  h.crash();
  await h.restart();
  expect(h.runtime.sessions).toHaveLength(0);
  expect(h.store.snapshot().tickets[0]?.assignments).toMatchObject([
    { endReason: 'limit_exceeded', limit: 'maxTurns' },
  ]);
  await h.stop();
});

test('stallMs resets on runtime activity and never fires on an idle worker', async () => {
  vi.useFakeTimers();
  const store = memoryStore();
  const rt = stubRuntime();
  const src = recordingSource();
  const interrupt = vi.spyOn(rt.runtime, 'interrupt');
  const framework = createFramework({
    playbooks: [{ ...playbook, limits: { stallMs: 50 } }],
    store,
    runtime: rt.runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
  });
  try {
    await framework.start();
    await src.say('!echo');
    await framework.settle();
    const session = rt.sent[0]?.session as string;
    rt.emit({ session, type: 'turn.started' });
    rt.emit({ session, type: 'turn.ended' });
    await vi.advanceTimersByTimeAsync(100);
    expect(interrupt).not.toHaveBeenCalled();
    rt.emit({ session, type: 'turn.started' });
    await vi.advanceTimersByTimeAsync(40);
    rt.emit({ session, type: 'tool.called', tool: 'read', ok: true });
    await vi.advanceTimersByTimeAsync(40);
    expect(interrupt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    await framework.settle();
    expect(interrupt).toHaveBeenCalledWith({ key: session });
    expect(store.snapshot().tickets[0]?.assignments[0]).toMatchObject({
      limit: 'stallMs',
      endReason: 'limit_exceeded',
    });
  } finally {
    await framework.stop();
    vi.useRealTimers();
  }
});

test('a stalled fake worker is interrupted before its next report', async () => {
  const h = await createHarness({
    playbooks: [{ ...playbook, limits: { stallMs: 10 } }],
    scripts: [
      [
        [
          { until: new Promise(() => {}) },
          { tool: 'report', args: { stage: 'done', state: 'progress', summary: 'too late' } },
        ],
      ],
    ],
  });
  await h.say('!echo');
  expect(h.runtime.sessions[0]?.turns[0]?.calls).toEqual([]);
  expect(h.store.snapshot().tickets[0]?.assignments[0]?.limit).toBe('stallMs');
  await h.stop();
});

test('a stall after a terminal report frees the slot without changing the outcome', async () => {
  vi.useFakeTimers();
  const store = memoryStore();
  const rt = stubRuntime();
  const src = recordingSource();
  const workspace = fakeWorkspace();
  const framework = createFramework({
    playbooks: [{ ...playbook, workspace: workspace.kind, limits: { stallMs: 50 } }],
    workspaces: [workspace],
    scheduler: { slots: 1 },
    store,
    runtime: rt.runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
  });
  try {
    await framework.start();
    await src.say('!echo first');
    await src.say('!echo next', { threads: ['cli:next'] });
    await framework.settle();
    const session = rt.sent[0]?.session as string;
    rt.emit({ session, type: 'turn.started' });
    await rt.sessions
      .get(session)
      ?.tools.find((t) => t.name === 'report')
      ?.invoke({
        state: 'ready',
        stage: 'done',
        summary: 'done',
      });
    await framework.settle();
    expect(rt.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    await framework.settle();
    expect(rt.closed).toContain(session);
    expect(rt.sent[1]?.text).toContain('!echo next');
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.snapshot().tickets[0]).toMatchObject({
      outcome: 'done',
      workspace: { released: { mode: 'destroy' } },
    });
  } finally {
    await framework.stop();
    vi.useRealTimers();
  }
});

test('an Input arriving after the final request starts cannot spend another turn', async () => {
  const started = deferred(),
    finish = deferred();
  const model = scriptedModel([
    async () => {
      started.resolve();
      await finish.promise;
      return { text: 'done' };
    },
  ]);
  const runtime = loopRuntime(model, { model: MODEL });
  const src = recordingSource();
  const store = memoryStore();
  const framework = createFramework({
    playbooks: [{ ...playbook, limits: { maxTurns: 1 } }],
    store,
    runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
  });
  await framework.start();
  await src.say('!echo');
  await started.promise;
  await src.say('wait');
  await framework.settle();
  finish.resolve();
  await runtime.idle();
  await framework.settle();
  expect(model.requests).toHaveLength(1);
  expect(store.snapshot().tickets[0]?.assignments[0]?.limit).toBe('maxTurns');
  await framework.stop();
});
