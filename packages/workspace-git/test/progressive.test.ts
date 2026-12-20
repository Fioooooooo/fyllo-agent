import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from '@fyllo-agent/core';
import type { Sandbox, WorkspaceHandle } from '@fyllo-agent/core/spi';
import { localSandbox, withSandbox } from '@fyllo-agent/sandbox';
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
  const acquire = () => backend.acquire(t, signal);
  const record = () =>
    JSON.parse(readFileSync(join(root, 'records', `${t.shortName}.json`), 'utf8'));
  const call = (workspace: WorkspaceHandle, name: string, args = {}) => {
    const tool = git.tools.find((x) => x.name === `workspace_${name}`) as ToolDefinition;
    return tool.invoke(args, toolContext({ ticket: t, workspace, signal }));
  };
  return { git, provider, prepare, acquire, call, orders, payments, record, root };
}

test('configuration and normalized shorthand', () => {
  const root = 'unused';
  const invalid: Partial<GitWorkspaceOptions>[] = [
    {},
    { repositories: {} },
    { repository: 'a', repositories: {} },
    { repositories: { Bad: { url: 'x' } } },
    { repositories: { a: { url: 'x' } }, checkout: ['b'] },
  ];
  for (const options of invalid) {
    expect(() => gitWorkspace({ root, ...options })).toThrow();
  }
  expect(
    gitWorkspace({ root, repository: 'https://example.com/._My App.git' }).repositoryName(
      undefined,
    ),
  ).toBe('my-app');
});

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
  expect(() => git.repositoryName(undefined)).toThrow(
    expect.objectContaining({ code: 'repository_required' }),
  );
  expect(await call(handle, 'acquire')).toMatchObject({ isError: true });
  expect((await call(handle, 'acquire', { repository: 'unknown' })).text).toContain(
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
  expect((await call(handle, 'repositories')).text).toContain('payments/: present');
  expect(Object.keys(await git.checkouts(t))).toEqual(['orders', 'payments']);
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

test.each([true, false])('preserves unowned directories, eager: %s', async (eager) => {
  const { prepare, call, acquire } = setup({ checkout: eager ? ['payments'] : [] });
  const sandbox = await acquire();
  await sandbox.writeFile('payments/edit', Buffer.from('mine'));
  const handle = await prepare();
  expect(handle.describe.includes("not this Ticket's checkout")).toBe(eager);
  expect((await call(handle, 'acquire', { repository: 'payments' })).text).toContain(
    'Move or remove it',
  );
  expect(Buffer.from(await sandbox.readFile('payments/edit')).toString()).toBe('mine');
});
