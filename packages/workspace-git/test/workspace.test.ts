import { PermanentError, type ToolDefinition } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { sandboxedWorkspaceContract } from '@fyllo-agent/testing/contract';
import { expect, test, vi } from 'vitest';
import { type GitPlan, gitWorkspace } from '../src/index.js';
import { directory, local, tools } from './helpers/workspace.js';

const app = { url: 'https://git.example.com/app.git' };
const signal = new AbortController().signal;

sandboxedWorkspaceContract('Git workspace lifecycle', async () => ({
  backend: localSandbox({ root: directory() }),
  workspace: gitWorkspace({ resolve: () => ({ repositories: { app } }) }),
}));

test('prepare only creates repos; resolve runs afresh for prepare and Git, never for shell', async () => {
  const sandbox = await localSandbox({ root: directory() }).acquire(TEST_TICKET, signal);
  const execute = vi.spyOn(sandbox, 'exec');
  const resolve = vi
    .fn<() => GitPlan>()
    .mockReturnValueOnce({ repositories: { app } })
    .mockReturnValue({ repositories: { app, lib: { url: 'git@example.com:lib.git' } } });
  const ws = gitWorkspace({ resolve });
  const first = await ws.prepare(TEST_TICKET, { sandbox, signal });
  expect(first).toMatchObject({ id: TEST_TICKET.id, cwd: 'repos', env: {} });
  expect(first.describe).not.toContain('example.com');
  const second = await ws.prepare(TEST_TICKET, { sandbox, signal });
  expect(second.describe).toContain('app, lib');
  expect(execute.mock.calls.map(([argv]) => argv)).toEqual([
    ['mkdir', '-p', 'repos'],
    ['mkdir', '-p', 'repos'],
  ]);
  const { git, exec } = tools(ws, toolContext({ workspace: { ...second, sandbox } }));
  await exec({ command: 'git --version' });
  expect(resolve).toHaveBeenCalledTimes(2);
  expect((await git({ action: 'clone' })).text).toContain('app, lib');
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(resolve).toHaveBeenNthCalledWith(1, TEST_TICKET, { signal });
});

test.each<GitPlan['repositories']>([
  {},
  { '': app },
  { '..': app },
  { 'a/b': app },
  { app: { url: '' } },
  { app: { url: 'https://user:secret@example.com/app' } },
  { app: { ...app, depth: 0 } },
  { app: { ...app, depth: 1.5 } },
])('configuration fails permanently before touching the sandbox: %o', async (repositories) => {
  const sandbox = await localSandbox({ root: directory() }).acquire(TEST_TICKET, signal);
  const execute = vi.spyOn(sandbox, 'exec');
  const ws = gitWorkspace({ resolve: () => ({ repositories }) });
  await expect(ws.prepare(TEST_TICKET, { sandbox, signal })).rejects.toBeInstanceOf(PermanentError);
  expect(execute).not.toHaveBeenCalled();
});

test('a transient lookup failure leaves the queue usable and hides raw diagnostics', async () => {
  const sandbox = await localSandbox({ root: directory() }).acquire(TEST_TICKET, signal);
  const ws = gitWorkspace({
    resolve: vi
      .fn()
      .mockRejectedValueOnce(new Error('private-path'))
      .mockResolvedValue({ repositories: { app } }),
  });
  await expect(ws.prepare(TEST_TICKET, { sandbox, signal })).rejects.toThrow(
    /^Could not resolve Git repositories\.$/,
  );
  expect((await ws.prepare(TEST_TICKET, { sandbox, signal })).cwd).toBe('repos');
});

const workspace = gitWorkspace({ resolve: () => ({ repositories: { app } }) });
const byName = new Map(workspace.tools?.map((tool) => [tool.name, tool]));
const git = byName.get('workspace_git') as ToolDefinition;
const exec = byName.get('workspace_exec') as ToolDefinition;

test('clone and fetch are read-only; both tools report a missing sandbox', async () => {
  expect([...byName.keys()]).toEqual(['workspace_git', 'workspace_exec']);
  const risk = git.risk;
  if (typeof risk !== 'function') throw new Error('expected risk per action');
  expect(['clone', 'fetch', 'switch', 'push'].map((action) => risk({ action }))).toEqual([
    'read',
    'read',
    'draft',
    'draft',
  ]);
  expect(exec.risk).toBe('draft');
  for (const tool of [git, exec])
    expect(await tool.invoke({}, toolContext())).toMatchObject({
      isError: true,
      text: expect.stringContaining('sandbox'),
    });
});

test.each([
  [{}, 'action'],
  [{ action: 'unknown' }, 'action'],
  [{ action: 'fetch' }, 'from'],
  [{ action: 'fetch', from: { branch: '..' } }, 'from.branch'],
  [{ action: 'fetch', from: { branch: 'b' }, to: { branch: 'b' } }, 'to'],
  [{ action: 'clone', dir: '..' }, 'dir'],
  [{ action: 'clone', dir: 'a/b' }, 'dir'],
  [{ action: 'clone', repository: '' }, 'repository'],
  [{ action: 'clone', to: { branch: 'b' } }, 'to'],
  [{ action: 'switch' }, 'to'],
  [{ action: 'push', to: { branch: 'a' }, from: {} }, 'from'],
  [{ action: 'push', to: { branch: 'a', force: true } }, 'to.force'],
  [{ action: 'clone', from: {} }, 'from.branch'],
  [{ action: 'clone', depth: 1 }, 'depth'],
  ...['@{-1}', 'HEAD', '-a', 'a..b', 'a.lock', 'a/.b', 'a b', 'a:', 'a*', 'a\\b', 'a[', 'a//b'].map(
    (branch): [unknown, string] => [{ action: 'switch', to: { branch } }, 'to.branch'],
  ),
])('rejects invalid Git argument %o at %s', async (args, field) => {
  const result = await git.input['~standard'].validate(args);
  expect(result.issues?.map((i) => i.path?.join('.'))).toContain(field);
});

test.each([
  [{ command: ' ' }, 'command'],
  [{ command: 'ls', cwd: '/tmp' }, 'cwd'],
  [{ command: 'ls', cwd: 'a/../../b' }, 'cwd'],
  [{ command: 'ls', timeoutMs: 2_147_483_648 }, 'timeoutMs'],
  [{ command: 'ls', timeoutMs: 0 }, 'timeoutMs'],
  [{ command: 'ls', timeoutMs: 1.5 }, 'timeoutMs'],
  [{ command: 'ls', timeoutSeconds: 1 }, 'timeoutSeconds'],
])('rejects invalid shell input %o at %s', async (args, field) => {
  const result = await exec.input['~standard'].validate(args);
  expect(result.issues?.map((i) => i.path?.join('.'))).toContain(field);
});

test('fetch accepts a branch from the remote', async () => {
  const fetch = { action: 'fetch', from: { branch: 'fix/app' } };
  expect(await git.input['~standard'].validate(fetch)).toEqual({ value: fetch });
});

test('the shell timer limit matches its schema', async () => {
  const args = { command: 'ls', timeoutMs: 2_147_483_647 };
  expect(await exec.input['~standard'].validate(args)).toEqual({ value: args });
  expect(exec.input['~standard'].jsonSchema.input({ target: 'draft-07' })).toMatchObject({
    properties: { timeoutMs: { maximum: args.timeoutMs } },
  });
});

test('independent shells, subdirectories, merged output and ordinary nonzero exits', async () => {
  const ws = await local({ app });
  await ws.exec({ command: 'mkdir -p app/src && cd app/src\nprintf abc > file' });
  expect((await ws.exec({ command: 'pwd' })).text.trim()).toMatch(/\/repos$/);
  const result = await ws.exec({
    command: 'cat file | tr a A; echo err >&2; exit 1',
    cwd: 'app/src',
  });
  expect(result.isError).toBeUndefined();
  expect(result.text).toContain('Exit code 1');
  expect(result.text).toContain('Abc');
  expect(result.text).toContain('err');
});

test('timeouts, cancellation and signals are tool errors; truncation is prominent', async () => {
  const ws = await local({ app });
  const sleep = { command: 'sleep 10' };
  expect(await ws.exec({ ...sleep, timeoutMs: 50 })).toMatchObject({
    isError: true,
    text: expect.stringMatching(/Timed out/),
  });
  expect(await ws.exec(sleep, { ...ws.ctx, signal: AbortSignal.timeout(50) })).toMatchObject({
    isError: true,
    text: expect.stringMatching(/Cancelled/),
  });
  expect(await ws.exec({ command: 'kill -TERM $$' })).toMatchObject({
    isError: true,
    text: expect.stringMatching(/SIGTERM/),
  });
  expect((await ws.exec({ command: "printf '%250000s' x" })).text).toMatch(/^Output truncated/);
});

test('failed Git lookup is a tool error and never forwards application diagnostics', async () => {
  const sandbox = await localSandbox({ root: directory() }).acquire(TEST_TICKET, signal);
  const cause = new PermanentError('secret value');
  const ws = gitWorkspace({
    resolve: () => {
      throw cause;
    },
  });
  const ctx = toolContext({ workspace: { id: TEST_TICKET.id, sandbox, describe: '', env: {} } });
  const warn = vi.fn();
  ctx.log = { ...ctx.log, warn };
  expect(await tools(ws, ctx).git({ action: 'clone' })).toEqual({
    isError: true,
    text: 'Could not resolve Git repositories.',
  });
  expect(warn).toHaveBeenCalledWith('Could not resolve Git repositories.');
  const failure = ws.prepare(TEST_TICKET, { sandbox, signal });
  await expect(failure).rejects.toBeInstanceOf(PermanentError);
  await expect(failure).rejects.toMatchObject({ cause });
});

test('prepare hides sandbox exceptions and retries after an interrupted directory command', async () => {
  const sandbox = await localSandbox({ root: directory() }).acquire(TEST_TICKET, signal);
  const cause = new Error('private information');
  const execute = vi.spyOn(sandbox, 'exec').mockRejectedValueOnce(cause).mockResolvedValueOnce({
    stopped: 'timeout',
    exitCode: null,
    signal: 'SIGTERM',
    durationMs: 120_000,
    output: '',
    totalChars: 0,
  });
  await expect(workspace.prepare(TEST_TICKET, { sandbox, signal })).rejects.toMatchObject({
    message: 'Cannot create repos/ in the sandbox.',
    cause,
  });
  await expect(workspace.prepare(TEST_TICKET, { sandbox, signal })).rejects.toThrow('timeout');
  expect(execute).toHaveBeenLastCalledWith(['mkdir', '-p', 'repos'], {
    timeoutMs: 120_000,
    signal,
  });
});
