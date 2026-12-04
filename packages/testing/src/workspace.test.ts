// Workspaces end to end (design 02, "Workspace"): prepare before the worker starts, the
// workspace's tools and `describe`, release by outcome. The real loop with a scripted model
// and the fake workspace; no tokens.
import {
  allowlistGate,
  createFramework,
  type FrameworkOptions,
  loopRuntime,
  type ModelMessage,
  PermanentError,
  type Playbook,
  type Ticket,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { cliSource } from './cli-source.js';
import { fakeRuntime } from './fake-runtime.js';
import { type FakeWorkspaceOptions, fakeWorkspace } from './fake-workspace.js';
import { memoryStore } from './memory-store.js';
import { type ModelStep, scriptedModel } from './scripted-model.js';

const MODEL = { provider: 'test', id: 'm' };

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

async function run(
  steps: ModelStep[],
  workspace: FakeWorkspaceOptions = {},
  extra: Partial<FrameworkOptions> = {},
) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL });
  const store = memoryStore();
  const cli = cliSource();
  const ws = fakeWorkspace({ files: { 'app.txt': 'helo' }, ...workspace });
  const fyllo = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [fixer],
    workspaces: [ws],
    ...extra,
  });
  await fyllo.start();
  await cli.say('!fix the greeting in app.txt');
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { model, ws, ticket, cli };
}

function toolResults(messages: ModelMessage[] = []) {
  return messages.flatMap((m) => (m.role === 'tool' ? [m.text] : []));
}

const report = (args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name: 'report', args: { summary: 's', ...args } }],
});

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
      `# Workspace\n\nA fake workspace for ${ticket.shortName}. Use workspace_list_files, workspace_read_file and workspace_write_file.`,
    );
    expect(first?.tools.map((t) => t.name)).toEqual([
      'report',
      'ack',
      'handback',
      'read',
      'workspace_list_files',
      'workspace_read_file',
      'workspace_write_file',
    ]);
    expect(toolResults(model.requests[2]?.messages)).toEqual(['helo', 'Wrote app.txt (5 chars).']);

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
    expect(toolResults(model.requests[2]?.messages).at(-1)).toBe('helo');
    expect(ws.calls.at(-1)).toEqual({ op: 'release', ticket: ticket.id, mode: 'destroy' });
    expect(ws.calls.filter((c) => c.op === 'release')).toHaveLength(1);
  });

  test('a failed ticket keeps its workspace for a person', async () => {
    const { ws, ticket } = await run([
      { toolCalls: [{ name: 'workspace_write_file', args: { path: 'app.txt', content: 'hel' } }] },
      () => {
        throw new PermanentError('the model refuses this request');
      },
    ]);
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'failed' });
    expect(ws.calls.at(-1)).toEqual({ op: 'release', ticket: ticket.id, mode: 'keep' });
    expect(ws.state(ticket.id)).toBe('kept');
    expect(ws.files(ticket.id)).toEqual({ 'app.txt': 'hel' });
    expect(ticket.workspace?.released?.mode).toBe('keep');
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

describe('createFramework: workspace checks at startup', () => {
  const base = () => ({
    store: memoryStore(),
    runtime: loopRuntime(scriptedModel(), { model: MODEL }),
    sources: [cliSource()],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
  });

  test("unknown kind, duplicate kinds, a workspace tool listed in a playbook's tools", () => {
    expect(() =>
      createFramework({
        ...base(),
        playbooks: [
          { ...fixer, workspace: 'git' },
          { ...fixer, id: 'other', tools: ['workspace_read_file'] },
        ],
        workspaces: [fakeWorkspace(), fakeWorkspace()],
      }),
    ).toThrow(
      [
        'Invalid Fyllo configuration:',
        "- workspace 'fake': two workspace providers have this kind",
        "- playbook 'fixer': workspace names unknown workspace kind 'git'",
        "- playbook 'other': tools names 'workspace_read_file', which comes with workspace 'fake'; set workspace: 'fake' instead",
      ].join('\n'),
    );
  });

  test('a workspace tool may not take the name of an application tool', () => {
    const ws = fakeWorkspace();
    const appTool = { ...(ws.tools[1] as (typeof ws.tools)[number]) };
    expect(() =>
      createFramework({ ...base(), playbooks: [fixer], workspaces: [ws], tools: [appTool] }),
    ).toThrow(
      "Invalid Fyllo configuration:\n- workspace 'fake' tool 'workspace_read_file': two tools have this name",
    );
  });

  test('builtinTools must be offered by the runtime', () => {
    const create = (offered: string[]) =>
      createFramework({
        ...base(),
        runtime: fakeRuntime({ capabilities: { builtinTools: offered } }),
        playbooks: [{ ...fixer, builtinTools: ['shell', 'edit'] }],
        workspaces: [fakeWorkspace()],
      });
    expect(() => create(['shell'])).toThrow(
      "playbook 'fixer': builtinTools names 'edit', which the runtime doesn't offer (it offers: shell)",
    );
    expect(() => create(['shell', 'edit'])).not.toThrow();
  });
});

test('after a restart, the workspace is prepared again before the worker relaunches', async () => {
  const store = memoryStore();
  const cli = cliSource();
  const ws = fakeWorkspace({ files: { 'app.txt': 'helo' } });
  let ids = 0;
  const engine = (runtime: ReturnType<typeof fakeRuntime>) =>
    createFramework({
      store: store.connect(),
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [fixer],
      workspaces: [ws],
      newId: () => `id-${++ids}`,
      lease: { ttlMs: 60 },
    });
  const settle = async (f: ReturnType<typeof engine>, rt: ReturnType<typeof fakeRuntime>) => {
    for (let i = 0; i < 100 && (rt.busy() || i === 0); i++) {
      await f.settle();
      await rt.settle();
    }
    await f.settle();
  };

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
