import { expect, test, vi } from 'vitest';
import { createHarness, type ModelStep } from '../src/index.js';
import { playbook, setup } from './helpers/framework-fixtures.js';

import { MODEL, report, runLoop } from './helpers/run-fixtures.js';

function route(triggerId: string, decision: Record<string, unknown> = {}) {
  return {
    tool: 'route',
    args: {
      decisions: [
        { kind: 'accept', triggerId, playbook: 'echo', reason: 'echo requested', ...decision },
      ],
    },
  };
}

test('the real loop routes a redacted candidate, then the Worker reports to the Source', async () => {
  const secret = 'hidden-value';
  const next: ModelStep = ({ model, messages }) => {
    if (messages.length > 1) return { text: 'finished' };
    if (model.id === 'router') {
      return { toolCalls: [{ name: 'route', args: route('cli:line-1').args }] };
    }
    return report({ state: 'ready', stage: 'done', message: 'echoed' });
  };
  const { model, ticket, cli, store } = await runLoop([next, next, next, next], {
    playbook,
    say: `maybe echo ${secret}`,
    options: {
      roles: { router: { model: { ...MODEL, id: 'router' } } },
      scheduler: { slots: 1 },
      secrets: { TOKEN: secret },
    },
  });
  expect(model.requests[0]?.model.id).toBe('router');
  expect(model.requests.some((r) => r.model.id === MODEL.id)).toBe(true);
  expect(JSON.stringify(model.requests)).not.toContain(secret);
  expect(ticket).toMatchObject({ outcome: 'done', mandate: { matchedBy: 'router' } });
  expect(cli.sent.at(-1)?.text).toBe('echoed');
  expect(store.snapshot().effects).toEqual([]);
});

test('route is restricted to the delivered card and its candidates; accept commits once', async () => {
  const h = await createHarness({
    playbooks: [playbook, { ...playbook, id: 'other', match: () => 'no' }],
    scripts: [
      [
        [
          { tool: 'report', args: {} },
          route('cli:wrong'),
          route('cli:line-1', { playbook: 'other' }),
          route('cli:line-1', { note: 'x '.repeat(31) }),
          route('cli:line-1', { title: 'Echo', note: 'brief' }),
          route('cli:line-1'),
        ],
      ],
      [[]],
    ],
  });
  await h.say('maybe echo');
  const [router, worker] = h.runtime.sessions;
  expect(router?.spec.role).toBe('router');
  expect(router?.spec.system.map((s) => s.name)).toEqual(['base', 'catalog']);
  expect(router?.spec.tools.map((t) => t.name)).toEqual(['route']);
  expect(router?.turns[0]?.calls.map((c) => c.result)).toMatchObject([
    { denied: expect.any(String) },
    { isError: true },
    { isError: true },
    { isError: true },
    { text: 'Decision recorded.' },
    { isError: true },
  ]);
  expect(JSON.parse(worker?.turns[0]?.messages[0]?.text ?? '')).toMatchObject({
    note: 'brief',
    ticket: { title: 'Echo' },
  });
  expect(h.store.snapshot().tickets).toMatchObject([{ mandate: { matchedBy: 'router' } }]);
  expect(h.store.snapshot().threads[0]?.batch).toEqual([]);
  expect(await h.framework.decisions()).toMatchObject([
    { by: 'router', kind: 'accept', reason: 'echo requested' },
  ]);
  expect((await h.framework.disposition('cli:line-1'))?.routing).toBeUndefined();
  expect(h.cli.sent).toHaveLength(1);
  await h.stop();
});

test('a handback returns to the router with its reason and ticket summary', async () => {
  const h = await createHarness({
    playbooks: [playbook],
    scripts: [
      [[], [{ tool: 'handback', args: { triggerId: 'cli:line-2', reason: 'unrelated' } }]],
      [[route('cli:line-2', { kind: 'ignore' })]],
    ],
  });
  await h.say('!echo one');
  await h.say('maybe another');
  const router = h.runtime.sessions[1];
  expect(JSON.parse(router?.turns[0]?.messages[0]?.text ?? '')).toMatchObject({
    handed_back: { from: 'id-1', reason: 'unrelated' },
    thread: { recent: ['!echo one'] },
    tickets_on_thread: [{ id: 'id-1' }],
  });
  expect(await h.framework.disposition('cli:line-2')).toMatchObject({
    handedBackBy: ['id-1'],
    decision: { kind: 'ignore' },
  });
  await h.stop();
});

test.each([
  ['observe', 'would_accept'],
  ['off', 'ignore'],
] as const)('inferred accepts respect mode %s', async (mode, kind) => {
  const h = await createHarness({
    playbooks: [{ ...playbook, mode }],
    scripts: [[[route('cli:line-1')]]],
  });
  await h.say('maybe echo', { addressed: null });
  expect(await h.framework.decisions()).toMatchObject([{ kind }]);
  expect(h.store.snapshot().tickets).toEqual([]);
  await h.stop();
});

test('same-thread cards wait, invalid turns and runtime failures finish as unavailable', async () => {
  const h = await createHarness({
    playbooks: [playbook],
    scripts: [
      [[route('cli:line-2')], [{ error: 'model offline' }]],
      [[route('cli:line-3', { kind: 'ignore' })]],
    ],
  });
  await h.cli.say('maybe one');
  await h.cli.say('maybe two');
  await h.settle();
  expect(h.runtime.sessions).toHaveLength(1);
  expect(h.runtime.sessions[0]?.turns).toHaveLength(2);
  expect(await h.framework.decisions()).toMatchObject([
    { kind: 'unavailable' },
    { kind: 'unavailable' },
  ]);
  await h.say('maybe three');
  expect(h.runtime.sessions[0]?.closed).toBe(true);
  expect((await h.framework.disposition('cli:line-3'))?.decision?.kind).toBe('ignore');
  expect(h.store.snapshot().effects).toEqual([]);
  await h.stop();
});

test('a crash after route committed does not replay the accept', async () => {
  const h = await createHarness({
    playbooks: [playbook],
    scripts: [[[route('cli:line-1'), { until: new Promise(() => {}) }]], [[]]],
  });
  await h.cli.say('maybe');
  await vi.waitFor(() => expect(h.store.snapshot().tickets).toHaveLength(1));
  h.crash();
  h.advance(120_000);
  await h.restart({ scripts: [[[]]] });
  expect(await h.framework.decisions()).toHaveLength(1);
  expect(h.store.snapshot().tickets).toHaveLength(1);
  expect(h.store.snapshot().threads[0]?.batch).toEqual([]);
  await h.stop();
});

test.each(['openSession', 'send'] as const)(
  'Router %s failures end the pending Decision',
  async (method) => {
    const { src, rt, framework, store } = setup();
    vi.spyOn(rt.runtime, method).mockRejectedValueOnce(new Error('offline'));
    await framework.start();
    await src.say('maybe');
    await framework.settle();
    expect((await framework.disposition('cli:1'))?.decision).toMatchObject({
      kind: 'unavailable',
      reason: 'router failed: offline',
    });
    expect(store.snapshot().effects).toEqual([]);
    await framework.stop();
  },
);

test('an undelivered answer survives restart and retries the original card', async () => {
  const h = await createHarness({
    playbooks: [playbook],
    scripts: [[[{ until: new Promise(() => {}) }]]],
  });
  await h.cli.say('maybe');
  await h.framework.settle();
  h.crash();
  h.advance(120_000);
  await h.restart({ scripts: [[[route('cli:line-1')]], [[]]] });
  expect(h.runtime.sessions[0]?.turns[0]?.messages[0]?.id).toBe('candidate:cli:line-1:2');
  expect(await h.framework.decisions()).toMatchObject([{ kind: 'accept' }]);
  await h.stop();
});
