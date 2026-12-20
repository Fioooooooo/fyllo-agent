// Workspaces end to end (design 02, "Workspace"): prepare before the worker starts, the
// workspace's tools and `describe`, release by outcome. The real loop with a scripted model
// and the fake workspace; no tokens.
import { PermanentError, type Playbook, type Ticket } from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { fakeRuntime } from '../src/fake-runtime.js';
import { type FakeWorkspaceOptions, fakeWorkspace } from '../src/fake-workspace.js';
import type { ModelStep } from '../src/scripted-model.js';
import { report, restartable, runLoop, toolResults } from './helpers/run-fixtures.js';

const fixer: Playbook = {
  id: 'fixer',
  version: 1,
  description: 'Fix a file',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!fix') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Fix the file in your workspace, then report.',
  workspace: 'fake',
  initialStage: 'fixing',
  stages: {
    fixing: { description: 'Fix it', next: ['done'] },
    done: { description: 'Fixed', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

async function run(steps: ModelStep[], workspace: FakeWorkspaceOptions = {}) {
  const ws = fakeWorkspace({ files: { 'app.txt': 'helo' }, ...workspace });
  const result = await runLoop(steps, {
    playbook: fixer,
    say: '!fix the greeting in app.txt',
    options: { workspaces: [ws] },
  });
  return { ...result, ws };
}

describe('a ticket with a workspace', () => {
  test('prepared before the worker starts; its tools and describe; destroyed when done', async () => {
    const { model, ws, ticket } = await run([
      { toolCalls: [{ name: 'workspace_read_file', args: { path: 'app.txt' } }] },
      {
        toolCalls: [{ name: 'workspace_write_file', args: { path: 'app.txt', content: 'hello' } }],
      },
      report({ state: 'ready', stage: 'done', message: 'Fixed.' }),
      { text: 'Done.' },
    ]);

    // The worker sees the workspace in its system prompt, after the playbook, and its tools.
    const first = model.requests[0];
    expect(first?.system.map((s) => s.name)).toEqual(['base', 'playbook', 'workspace']);
    expect(first?.system.at(-1)?.text).toBe(
      `# Workspace\n\nA fake workspace for ${ticket.shortName}. Use workspace_read_file and workspace_write_file.`,
    );
    expect(first?.tools.map((t) => t.name)).toEqual([
      'report',
      'ack',
      'handback',
      'read',
      'follow_thread',
      'unfollow_thread',
      'workspace_read_file',
      'workspace_write_file',
    ]);
    expect(toolResults(model.requests[2]?.messages).map((r) => r.text)).toEqual([
      'helo',
      'Wrote app.txt (5 chars).',
    ]);

    // Prepared by its effect, again before the launch (idempotent), released at the end.
    expect(ws.calls).toEqual([
      { op: 'prepare', ticket: ticket.id },
      { op: 'prepare', ticket: ticket.id },
      { op: 'release', ticket: ticket.id, mode: 'destroy' },
    ]);
    expect(ws.files(ticket.id)).toBeUndefined();
    expect(ticket).toMatchObject({
      status: 'ended',
      outcome: 'done',
      shortName: expect.stringMatching(/^fixer-fix-the-greeting-in-[a-z0-9]{6}$/),
      workspace: {
        kind: 'fake',
        id: `fake-${ticket.shortName}`,
        cwd: `/workspaces/${ticket.shortName}`,
        preparedAt: expect.any(Date),
        released: { mode: 'destroy', at: expect.any(Date) },
      },
    });
    // Workspace tools go through the ledger, with their risk.
    expect(ticket.toolCalls).toMatchObject([
      { n: 1, tool: 'workspace_read_file', risk: 'read', outcome: 'ok' },
      { n: 2, tool: 'workspace_write_file', risk: 'draft', outcome: 'ok' },
    ]);
  });

  test('ended in the middle of a turn: the release waits until the turn is over', async () => {
    const { model, ws, ticket } = await run([
      report({ state: 'ready', stage: 'done', message: 'Fixed.' }),
      // Still the same turn: the workspace must still be there.
      { toolCalls: [{ name: 'workspace_read_file', args: { path: 'app.txt' } }] },
      { text: 'Done.' },
    ]);
    expect(toolResults(model.requests[2]?.messages).at(-1)?.text).toBe('helo');
    expect(ws.calls.at(-1)).toEqual({ op: 'release', ticket: ticket.id, mode: 'destroy' });
    expect(ws.calls.filter((c) => c.op === 'release')).toHaveLength(1);
  });

  test('a workspace that cannot be prepared blocks the ticket; the worker never starts', async () => {
    const { model, ticket } = await run([], {
      failPrepare: () => new PermanentError('no disk space'),
    });
    expect(model.requests).toEqual([]);
    expect(ticket.status).toBe('open');
    expect(ticket.effectFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'prepare_workspace',
          error: 'PermanentError: no disk space',
          permanent: true,
        }),
      ]),
    );
    expect(ticket.workspace?.preparedAt).toBeUndefined();
  });
});

test('after a restart, the workspace is prepared again before the worker relaunches', async () => {
  const ws = fakeWorkspace({ files: { 'app.txt': 'helo' } });
  const { store, cli, engine, settle } = restartable({ playbooks: [fixer], workspaces: [ws] });

  // Before the restart: the worker edits the file and waits for the person.
  const rt1 = fakeRuntime({
    scripts: [
      [
        [
          { tool: 'workspace_write_file', args: { path: 'app.txt', content: 'hello' } },
          { tool: 'report', args: { state: 'ready', summary: 'Fixed; please check' } },
        ],
      ],
    ],
  });
  const first = engine(rt1);
  await first.start();
  await cli.say('!fix the greeting');
  await settle(first, rt1);
  await first.stop();
  const id = (store.snapshot().tickets[0] as Ticket).id;
  expect(ws.calls).toEqual([
    { op: 'prepare', ticket: id },
    { op: 'prepare', ticket: id },
  ]);

  // After the restart, the person writes: prepared again (the kept work is there), relaunched.
  const rt2 = fakeRuntime({
    scripts: [
      [
        [
          { tool: 'workspace_read_file', args: { path: 'app.txt' } },
          { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } },
        ],
      ],
    ],
  });
  const second = engine(rt2);
  await second.start();
  await cli.say('looks good');
  await settle(second, rt2);
  await second.stop();
  const call = rt2.sessions[0]?.turns[0]?.calls[0];
  expect(call && 'text' in call.result ? call.result.text : '').toBe('hello');
  expect(rt2.sessions[0]?.spec.workspace).toMatchObject({ id: expect.stringContaining('fake-') });
  expect(ws.calls).toEqual([
    { op: 'prepare', ticket: id },
    { op: 'prepare', ticket: id },
    { op: 'prepare', ticket: id },
    { op: 'release', ticket: id, mode: 'destroy' },
  ]);
});

test('a Worker sees only its Playbook, kit and Workspace tools, in order', async () => {
  const ws = fakeWorkspace();
  const [read] = ws.tools ?? [];
  if (!read) throw new Error('missing fixture');
  const playbook = {
    ...fixer,
    tools: [{ ...read, name: 'direct' }],
    kits: [{ instructions: 'key: secret-for-kit', tools: [{ ...read, name: 'kit' }] }],
  };
  const other = {
    ...fixer,
    id: 'other',
    match: () => 'no' as const,
    tools: [{ ...read, name: 'private' }],
  };
  const { engine, cli, settle, store } = restartable({
    playbooks: [playbook, other],
    workspaces: [ws],
    secrets: { KEY: 'secret-for-kit' },
  });
  const rt = fakeRuntime({ scripts: [[[{ tool: 'private', args: {} }]]] });
  const f = engine(rt);
  await f.start();
  await cli.say('!fix this');
  await settle(f, rt);
  await f.stop();
  expect(rt.sessions[0]?.spec.tools.map((t) => t.name)).toEqual([
    'report',
    'ack',
    'handback',
    'read',
    'follow_thread',
    'unfollow_thread',
    'direct',
    'kit',
    'workspace_read_file',
    'workspace_write_file',
  ]);
  expect(JSON.stringify(rt.sessions[0]?.spec.system)).not.toContain('secret-for-kit');
  expect(store.snapshot().tickets[0]?.toolCalls).toMatchObject([
    { tool: 'private', outcome: 'unavailable' },
  ]);
});

test('relaunch checks the recorded Workspace kind for conflicts', async () => {
  const ws = fakeWorkspace();
  const playbooks = [fixer];
  const { engine, cli, settle, store } = restartable({ playbooks, workspaces: [ws] });
  const rt = fakeRuntime({
    scripts: [[[{ tool: 'report', args: { state: 'ready', summary: 'check' } }]]],
  });
  const first = engine(rt);
  await first.start();
  await cli.say('!fix this');
  await settle(first, rt);
  await first.stop();
  playbooks[0] = { ...fixer, workspace: undefined, tools: ws.tools?.map((t) => ({ ...t })) };
  const next = fakeRuntime();
  const second = engine(next);
  await second.start();
  await cli.say('continue');
  await settle(second, next);
  await second.stop();
  expect(store.snapshot().tickets[0]?.effectFailures).toMatchObject([
    {
      kind: 'launch',
      permanent: true,
      error: expect.stringContaining("tools[0], workspace 'fake'"),
    },
  ]);
});

test('a tool gets the Sandbox from the prepared handle', async () => {
  const ws = fakeWorkspace({ files: { a: 'one' } });
  const sandbox: import('@fyllo-agent/core/spi').Sandbox = {
    async exec() {
      throw new Error();
    },
    async readFile() {
      return new Uint8Array();
    },
    async writeFile() {},
  };
  const [read] = ws.tools ?? [];
  if (!read) throw new Error('missing fixture');
  let seen: typeof sandbox | undefined;
  await runLoop([{ toolCalls: [{ name: 'probe', args: { path: 'a' } }] }, { text: 'Done.' }], {
    playbook: {
      ...fixer,
      tools: [
        {
          ...read,
          name: 'probe',
          async invoke(_, ctx) {
            seen = ctx.workspace?.sandbox;
            return { text: 'ok' };
          },
        },
      ],
    },
    say: '!fix this',
    options: {
      workspaces: [
        {
          ...ws,
          async prepare(ticket, signal) {
            return { ...(await ws.prepare(ticket, signal)), sandbox };
          },
        },
      ],
    },
  });
  expect(seen).toBe(sandbox);
});
