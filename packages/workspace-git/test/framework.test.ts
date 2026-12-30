import { withSandbox } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { expect, test, vi } from 'vitest';
import { report, runLoop, toolResults, triage } from '../../testing/test/helpers/run-fixtures.js';
import { gitWorkspace } from '../src/index.js';
import { makeRemote } from './helpers/repos.js';
import { directory } from './helpers/workspace.js';

test('Fyllo binds the two tools, validates before invoking, redacts records and releases the sandbox', async () => {
  const app = { url: makeRemote(directory(), { a: 'contents' }) };
  const password = 'example-password';
  const lib = {
    url: 'https://example.com/lib',
    credentials: { type: 'https', username: 'alice', password },
  } as const;
  const resolve = vi.fn(() => ({ repositories: { app, lib } }));
  const backend = localSandbox({ root: directory() });
  const acquire = backend.acquire;
  backend.acquire = async (ticket, signal) => {
    const sandbox = await acquire(ticket, signal);
    sandbox.withCredentials = async () => ({
      operation: { status: 'notStarted', error: new Error(password) },
      cleanup: { status: 'completed' },
    });
    return sandbox;
  };
  const released = vi.spyOn(backend, 'release');
  const { model, ticket, store } = await runLoop(
    [
      {
        toolCalls: [
          { name: 'workspace_git', args: { action: 'switch', from: { branch: 'invalid' } } },
        ],
      },
      { toolCalls: [{ name: 'workspace_git', args: { action: 'clone', repository: 'lib' } }] },
      { toolCalls: [{ name: 'workspace_git', args: { action: 'clone', repository: 'app' } }] },
      { toolCalls: [{ name: 'workspace_exec', args: { cwd: 'app', command: 'cat a' } }] },
      report({ state: 'ready', stage: 'done', message: 'Done.' }),
      { text: 'Done.' },
    ],
    {
      playbook: { ...triage, workspace: 'git' },
      say: '!triage',
      options: { workspaces: [withSandbox(backend, gitWorkspace({ resolve }), { kind: 'git' })] },
    },
  );
  const first = model.requests[0];
  expect(first?.system.at(-1)?.text).toMatch(/repos\/.*app, lib/s);
  expect(first?.tools.filter((t) => t.name.startsWith('workspace_')).map((t) => t.name)).toEqual([
    'workspace_git',
    'workspace_exec',
  ]);
  expect(resolve).toHaveBeenCalledTimes(4);
  expect(ticket.toolCalls.slice(0, 4)).toMatchObject([
    { outcome: 'invalid' },
    { risk: 'read', outcome: 'error' },
    { risk: 'read', outcome: 'ok' },
    { risk: 'draft', outcome: 'ok' },
  ]);
  expect(toolResults(model.requests[4]?.messages).at(-1)?.text).toContain('contents');
  expect(JSON.stringify([model.requests, store.snapshot().toolCalls])).not.toContain(password);
  expect(ticket.workspace).toMatchObject({
    id: ticket.id,
    cwd: 'repos',
    released: { mode: 'destroy' },
  });
  expect(released).toHaveBeenCalledTimes(1);
});
