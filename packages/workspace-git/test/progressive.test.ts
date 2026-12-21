import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from '@fyllo-agent/core';
import { withSandbox } from '@fyllo-agent/core';
import type { Sandbox, WorkspaceHandle } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { toolContext } from '@fyllo-agent/testing';
import { afterEach, expect, test } from 'vitest';
import { type GitWorkspaceOptions, gitWorkspace } from '../src/index.js';
import { makeRemote, sh, tempDir, ticket } from './helpers/repos.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const t = ticket('multi');
const signal = new AbortController().signal;
function setup(options: Partial<GitWorkspaceOptions> = {}) {
  const root = tempDir('multi');
  dirs.push(root);
  const orders = makeRemote(join(root, 'orders'), { 'README.md': 'orders' });
  const payments = makeRemote(join(root, 'payments'), { 'README.md': 'payments' });
  const repositories = {
    orders: { url: orders, about: 'Order state' },
    payments: { url: payments },
    web: { url: 'unused' },
  };
  const git = gitWorkspace({ root, repositories, ...options });
  const backend = localSandbox({ root: join(root, 'sandboxes') });
  const provider = withSandbox(backend, git, { kind: 'git' });
  const prepare = () => provider.prepare(t, signal);
  const call = (workspace: WorkspaceHandle, name: string, args = {}) => {
    const tool = git.tools.find((x) => x.name === `workspace_${name}`) as ToolDefinition;
    return tool.invoke(args, toolContext({ ticket: t, workspace, signal }));
  };
  return { git, prepare, call, orders, payments, root };
}

test('one lazy entry keeps root paths but allows an omitted repository', async () => {
  const root = tempDir('lazy');
  dirs.push(root);
  const { prepare, call } = setup({
    repositories: { orders: { url: makeRemote(root, { 'README.md': 'lazy' }) } },
  });
  const handle = await prepare();
  expect(handle.cwd).toBeUndefined();
  expect(handle.describe).toContain('Checked out now: none');
  expect((await call(handle, 'exec', { command: 'pwd; ls -A' })).data).toMatchObject({
    exitCode: 0,
  });
  expect((await call(handle, 'acquire')).text).toContain('Checked out `orders`');
  expect((await call(handle, 'read_file', { path: 'orders/README.md' })).text).toBe('lazy');
  expect((await prepare()).cwd).toBeUndefined();
});

test('the allowlist, not the number of checkouts, determines omission and cwd', async () => {
  const { prepare, call, git, orders, payments } = setup({ checkout: ['orders'] });
  const handle = await prepare();
  expect(handle.cwd).toBeUndefined();
  expect(handle.describe).toContain('orders: Order state');
  expect(() => git.repositoryName(undefined)).toThrow('Specify a repository');
  await expect(call(handle, 'acquire', { repository: 'unknown' })).rejects.toThrow(
    'orders, payments, web',
  );
  expect((await call(handle, 'read_file', { path: 'orders/README.md' })).text).toBe('orders');
  expect((await call(handle, 'exec', { cwd: 'orders', command: 'cat README.md' })).text).toContain(
    'orders',
  );
  const sandbox = handle.sandbox as Sandbox;
  await expect(git.push(t, { repository: 'payments', sandbox, signal })).rejects.toMatchObject({
    code: 'no_checkout',
  });
  const args = { repository: 'payments' };
  expect((await call(handle, 'acquire', args)).text).toContain(git.branchName(t));
  expect((await call(handle, 'acquire', args)).text).toContain('(already checked out)');
  expect((await call(handle, 'repositories')).text).toContain('payments/: checked out');
  await call(handle, 'exec', {
    cwd: 'payments',
    command: 'echo fix >> README.md && git commit -am fix',
  });
  expect(await git.push(t, { ...args, sandbox, signal })).toMatchObject({
    repository: 'payments',
    created: true,
  });
  expect(sh('git', ['branch'], payments)).toContain(git.branchName(t));
  expect(sh('git', ['branch'], orders)).not.toContain(git.branchName(t));
});

test('a new Sandbox gets the recorded checkouts again, from the last push', async () => {
  const { git, prepare, call, root } = setup({ checkout: ['payments'] });
  const handle = await prepare();
  await call(handle, 'acquire', { repository: 'orders' });
  await call(handle, 'exec', {
    command: 'echo change >> README.md && git commit -am fix',
    cwd: 'payments',
  });
  const sandbox = handle.sandbox as Sandbox;
  const { commit } = await git.push(t, { repository: 'payments', sandbox, signal });
  rmSync(join(root, 'sandboxes', t.shortName), { recursive: true });
  const again = await prepare();
  expect((await call(again, 'read_file', { path: 'orders/README.md' })).text).toBe('orders');
  const head = await call(again, 'exec', { cwd: 'payments', command: 'git rev-parse HEAD' });
  expect(head.text).toContain(commit);
  expect(await git.checkout(t, 'payments')).toMatchObject({ startedFrom: 'branch' });
});
