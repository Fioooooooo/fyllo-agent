import { allowlistGate, type DomainEvent, type TriggerInput } from '@fyllo-agent/core';
import { assert, expect, test } from 'vitest';
import { fakeRuntime } from '../src/fake-runtime.js';
import { fakeWorkspace } from '../src/fake-workspace.js';
import { deferred, done, restartable, triage, useHarness } from './helpers/run-fixtures.js';

const follow = { tool: 'follow_thread', args: { thread: 'cli:review' } };
const system = { id: 'reviews', kind: 'system' } as const;

test('follow feedback, end on a Source event and resume the same Ticket with a fresh workspace', async () => {
  const workspace = fakeWorkspace();
  const events: DomainEvent[] = [];
  const gate = allowlistGate({ cli: { humans: ['me', 'reviewer'] } });
  const admitted: string[] = [];
  const { store, cli, engine, settle } = restartable({
    playbooks: [
      {
        ...triage,
        workspace: workspace.kind,
        endOn: (t) => (t.kind === 'review.closed' ? 'closed' : null),
      },
    ],
    gate: {
      admit(t, ctx) {
        admitted.push(t.id);
        return gate.admit(t, ctx);
      },
    },
    workspaces: [workspace],
    observers: [{ on: (e) => void events.push(e) }],
  });
  const runtime = fakeRuntime({
    scripts: [
      [[follow], []],
      [
        [{ tool: 'workspace_write_file', args: { path: 'note', content: 'checked again' } }],
        [done],
      ],
    ],
  });
  const framework = engine(runtime);
  const say = async (line: string, overrides?: Partial<TriggerInput>) => {
    await cli.say(line, overrides);
    await settle(framework, runtime);
  };
  await framework.start();
  try {
    await say('!triage the issue', { links: ['cli:review'] });
    const original = store.snapshot().tickets[0];
    assert.isDefined(original);
    const { id, mandate } = original;
    expect(original.threads).toEqual([
      { thread: 'cli:main', kind: 'owner' },
      { thread: 'cli:review', kind: 'context' },
    ]);

    await say('#review also fails on Firefox', { addressed: null });
    expect(runtime.sessions[0]?.turns[1]?.messages[0]?.text).toContain('also fails on Firefox');
    expect(await framework.disposition('cli:line-2')).toMatchObject({
      deliveredTo: [id],
      admission: { strength: 'inferred' },
    });

    await say('#review finished', { kind: 'review.closed', actor: system });
    expect(store.snapshot().tickets).toMatchObject([{ id, status: 'ended', outcome: 'closed' }]);
    expect(runtime.sessions[0]?.turns).toHaveLength(2);
    expect(runtime.sessions[0]?.closed).toBe(true);
    expect(workspace.calls.at(-1)).toEqual({ op: 'release', ticket: id, mode: 'destroy' });

    await say('#review another comment', { addressed: null });
    await say('automated update', { actor: system });
    await say('reopen it', { actor: { id: 'outsider', kind: 'human' } });
    expect(runtime.sessions).toHaveLength(1);
    expect(store.snapshot().tickets[0]?.status).toBe('ended');
    admitted.length = 0;
    await say('please revisit', { addressed: null, actor: { id: 'reviewer', kind: 'human' } });
    expect(admitted).toEqual(['cli:line-7', 'cli:line-1']);
    expect(store.snapshot().tickets).toMatchObject([
      { id, mandate, status: 'open', threads: original.threads },
    ]);
    expect(events.filter((e) => e.type === 'ticket.resumed')).toMatchObject([{ ticket: { id } }]);
    expect(runtime.sessions[1]?.turns).toHaveLength(1);
    expect(
      JSON.parse(runtime.sessions[1]?.turns[0]?.messages[0]?.text ?? '{}').resume.input.text,
    ).toBe('please revisit');
    expect(store.snapshot().tickets[0]?.inputs.at(-1)).toMatchObject({
      text: 'please revisit',
      consumed: true,
    });
    expect(workspace.files(id)).toEqual({ note: 'checked again' });

    await say('thanks');
    expect(store.snapshot().tickets).toMatchObject([{ id, status: 'ended', outcome: 'done' }]);
    expect(workspace.state(id)).toBeUndefined();
    expect(runtime.scriptErrors()).toEqual([]);
  } finally {
    await framework.stop();
  }
});

const start = useHarness();

test('a revoked origin cannot be revived by an admitted person', async () => {
  let requesterAllowed = true;
  const h = await start({
    playbooks: [triage],
    scripts: [[[done]]],
    gate: {
      admit: (t) => ({
        strength: requesterAllowed || t.actor.id === 'reviewer' ? 'explicit' : 'none',
        reason: 'current access',
      }),
    },
  });
  await h.say('!triage');
  requesterAllowed = false;
  await h.say('please revisit', { addressed: null, actor: { kind: 'human', id: 'reviewer' } });
  expect(h.runtime.sessions).toHaveLength(1);
  expect(h.store.snapshot().tickets).toMatchObject([{ status: 'ended', outcome: 'done' }]);
  expect(h.events.some((e) => e.type === 'ticket.resumed')).toBe(false);
});

test('an open owner wins; with both ended, only the first eligible owner resumes', async () => {
  const handback = {
    tool: 'handback',
    args: { triggerId: 'cli:line-2', reason: 'different issue' },
  };
  const h = await start({
    playbooks: [triage],
    scripts: [[[], [handback, done]], [[], [done]], [[]]],
  });
  await h.say('!triage first');
  await h.say('!triage second');
  const [first, second] = h.store.snapshot().tickets;
  assert.isDefined(first);
  assert.isDefined(second);
  await h.say('finish the second issue');
  expect(await h.framework.disposition('cli:line-3')).toMatchObject({
    deliveredTo: [second.id],
    ownedBy: second.id,
  });
  await h.say('please revisit');
  expect(await h.framework.disposition('cli:line-4')).toMatchObject({
    deliveredTo: [first.id],
    ownedBy: first.id,
  });
  expect(h.events.filter((e) => e.type === 'ticket.resumed')).toMatchObject([
    { ticket: { id: first.id } },
  ]);
});

test('a follow-up during the last turn waits for cleanup; the new card consumes it once', async () => {
  const workspace = fakeWorkspace();
  const finish = deferred();
  const started = deferred();
  let now = Date.now();
  const { store, cli, engine, settle } = restartable({
    clock: () => new Date(now),
    workspaces: [workspace],
    playbooks: [
      { ...triage, workspace: workspace.kind, endOn: (t) => (t.kind === 'closed' ? 'done' : null) },
    ],
  });
  const runtime = fakeRuntime({
    capabilities: { inputConsumed: false },
    scripts: [
      [
        () => {
          started.resolve();
          return [{ until: finish.promise }];
        },
      ],
      [[]],
    ],
  });
  const f = engine(runtime);
  await f.start();
  try {
    await cli.say('!triage');
    await started.promise;
    await cli.say('closed', { kind: 'closed', actor: system });
    await cli.say('please recheck');
    await f.settle();
    expect(runtime.sessions).toHaveLength(1);
    expect(runtime.sessions[0]?.closed).toBe(false);
    expect(workspace.calls.some((call) => call.op === 'release')).toBe(false);

    finish.resolve();
    await runtime.settle();
    await f.settle();
    now += 1000;
    await settle(f, runtime);
    expect(runtime.sessions[0]?.closed).toBe(true);
    expect(workspace.calls.map((call) => call.op)).toEqual([
      'prepare',
      'prepare',
      'release',
      'prepare',
      'prepare',
    ]);
    const ticket = store.snapshot().tickets[0];
    expect(ticket?.inputs.at(-1)).toMatchObject({ text: 'please recheck', consumed: true });
    expect(runtime.sessions[1]?.turns).toHaveLength(1);
    expect(runtime.sessions[1]?.turns[0]?.messages).toMatchObject([
      { id: ticket?.inputs.at(-1)?.id },
    ]);
  } finally {
    finish.resolve();
    await f.stop();
  }
});

test('a Worker follows a link supplied on feedback, not present on the origin', async () => {
  const h = await start({
    playbooks: [triage],
    scripts: [
      [
        [],
        (view) => {
          const feedback = JSON.parse(view.messages[0]?.text ?? '{}').input;
          return [{ tool: 'follow_thread', args: { thread: feedback.links[0] } }];
        },
        [],
      ],
    ],
  });
  await h.say('!triage');
  await h.say('see the review', { links: ['cli:review'] });
  await h.say('#review changes requested', { addressed: null });
  expect(h.runtime.sessions[0]?.turns[2]?.messages[0]?.text).toContain('changes requested');
});
