// The git workspace in a running framework: prepared at accept, the worker reads, edits, tests
// and commits through its tools, and the checkout is destroyed when the ticket is done. The real
// loop with a scripted model; no tokens.
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type Playbook,
  type Ticket,
} from '@fyllo-agent/core';
import { cliSource, type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { afterEach, expect, test } from 'vitest';
import { makeRemote, sh, tempDir } from './__tests__/repos.js';
import { gitWorkspace } from './git-workspace.js';

const fixer: Playbook = {
  id: 'fixer',
  version: 1,
  description: 'Fix a bug in the repository',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!fix') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Fix the bug, run the test, commit, then report.',
  workspace: 'git',
  initialStage: 'fixing',
  stages: {
    fixing: { description: 'Fix it', next: ['done'] },
    done: { description: 'Fixed', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});

test('a worker fixes a bug in its checkout; the checkout is destroyed when done', async () => {
  dir = tempDir('framework');
  const remote = makeRemote(dir, {
    'greet.js': 'export const greet = () => "helo";\n',
    'test.sh': 'grep -q \'"hello"\' greet.js && echo PASS || { echo FAIL; exit 1; }\n',
  });
  const ws = gitWorkspace({
    root: join(dir, 'root'),
    repository: remote,
    isolation: 'none',
    notes: 'Run the test with `sh test.sh`.',
  });
  let checkout = '';
  let log = '';
  const model = scriptedModel([
    call('workspace_search', { pattern: 'helo' }),
    call('workspace_edit_file', { path: 'greet.js', oldText: '"helo"', newText: '"hello"' }),
    call('workspace_exec', { command: 'sh test.sh && git commit -qam "Fix the greeting"' }),
    () => {
      // Before the report ends the ticket: the commit is on the ticket's branch.
      log = sh('git', ['log', '-1', '--format=%s %D'], checkout).trim();
      return call('report', { summary: 's', state: 'ready', stage: 'done', message: 'Fixed.' });
    },
    { text: 'Done.' },
  ]);
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const store = memoryStore();
  const cli = cliSource();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [fixer],
    workspaces: [ws],
  });
  await fyllo.start();
  await cli.say('!fix the greeting');
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    const t = store.snapshot().tickets[0];
    if (t && !checkout) checkout = ws.checkoutPath(t);
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();

  const ticket = store.snapshot().tickets[0] as Ticket;
  const first = model.requests[0];
  expect(first?.tools.map((t) => t.name).filter((n) => n.startsWith('workspace_'))).toEqual([
    'workspace_list_files',
    'workspace_read_file',
    'workspace_search',
    'workspace_write_file',
    'workspace_edit_file',
    'workspace_exec',
  ]);
  const workspaceSection = first?.system.at(-1)?.text ?? '';
  expect(workspaceSection).toContain(`on the branch \`fyllo/${ticket.shortName}\``);
  expect(workspaceSection).toContain('Run the test with `sh test.sh`.');

  const results = (model.requests.at(-1)?.messages ?? []).flatMap((m: ModelMessage) =>
    m.role === 'tool' ? [m.text] : [],
  );
  expect(results.slice(0, 3)).toEqual([
    'greet.js:1:export const greet = () => "helo";',
    'Edited greet.js: replaced 1 occurrence.',
    expect.stringMatching(/^Exit code 0 after .*\n\nPASS\n$/),
  ]);
  expect(log).toBe(`Fix the greeting HEAD -> fyllo/${ticket.shortName}`);

  expect(ticket).toMatchObject({
    outcome: 'done',
    workspace: {
      kind: 'git',
      id: `git-${ticket.shortName}`,
      cwd: checkout,
      released: { mode: 'destroy' },
    },
  });
  expect(existsSync(checkout)).toBe(false);
});
