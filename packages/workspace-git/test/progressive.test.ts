import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const both = ['orders', 'payments'];
const args = { repository: 'payments' };
const at = (root: string) => join(root, 'sandboxes', t.shortName);
const file = (root: string) => join(root, 'records', `${t.shortName}.json`);

test.each(['replace', 'crash', 'partial', 'retry'])(
  'recover a batch once: %s',
  async (mode) => {
    let fetches = 0;
    const { prepare, acquire, record, call, root, provider } = setup({
      checkout: both,
      credentials() {
        if (++fetches === 4 && mode === 'retry') throw new Error('offline');
        return undefined;
      },
    });
    await prepare();
    await provider.release(t, 'keep');
    await prepare();
    expect(record().losses).toEqual([]);
    const before = record().checkouts.payments;
    rmSync(mode === 'partial' ? join(at(root), 'work', 'orders') : at(root), { recursive: true });
    if (mode === 'crash') await acquire();
    if (mode === 'retry') await expect(prepare()).rejects.toThrow('offline');
    const handle = await prepare();
    expect(handle.describe).toContain('was not found');
    expect((await call(handle, 'repositories')).text).toContain('was not found');
    await prepare();
    expect(record().losses).toHaveLength(1);
    expect(record().losses[0].repositories.map((entry: { name: string }) => entry.name)).toEqual(
      mode === 'partial' ? ['orders'] : both,
    );
    if (mode === 'partial') expect(record().checkouts.payments).toEqual(before);
    for (const name of both)
      expect((await call(handle, 'read_file', { path: `${name}/README.md` })).text).toBe(name);
    const leftover = join(root, 'tmp', `${t.shortName}-unfinished`);
    writeFileSync(leftover, '');
    await provider.release(t, 'destroy');
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(file(root))).toBe(false);
    await prepare();
    expect(record().losses).toEqual([]);
  },
  20000,
);

test.each(['prepare', 'acquire', 'rebuild'])('moved checkout: %s', async (mode) => {
  let count = 0;
  const { prepare, record, root, call } = setup({
    credentials() {
      if (++count === 2) throw new Error('offline');
      return undefined;
    },
  });
  const handle = await prepare();
  await call(handle, 'acquire', args);
  const original = record().checkouts.payments;
  const dir = join(at(root), 'work', 'payments');
  const old = `${dir}-old`;
  writeFileSync(join(dir, 'edit'), 'mine');
  renameSync(dir, old);
  expect((await call(handle, 'repositories')).text).toContain('missing');
  expect(record().losses).toEqual([]);
  expect(await call(handle, 'acquire', args)).toEqual({ isError: true, text: 'offline' });
  expect(record().checkouts.payments.state).toBe('lost');
  const history = (await call(handle, 'repositories')).text;
  expect(history).toContain('was not found');
  expect(history).not.toMatch(/rebuilt|is ready/);
  if (mode !== 'rebuild') renameSync(old, dir);
  if (mode !== 'prepare') await call(handle, 'acquire', args);
  await prepare();
  const current = await prepare();
  const made = record().checkouts.payments;
  expect(made.state).toBe('ready');
  expect(record().losses).toHaveLength(1);
  const marker = (path: string) =>
    JSON.parse(readFileSync(join(path, '.git', 'fyllo-checkout.json'), 'utf8')).acquisition;
  expect(marker(dir)).toBe(made.acquisition);
  if (mode === 'rebuild') {
    expect(marker(old)).toBe(original.acquisition);
    expect(made.acquisition).not.toBe(original.acquisition);
  } else {
    expect(count).toBe(2);
    expect(made).toEqual(original);
  }
  expect(readFileSync(join(mode === 'rebuild' ? old : dir, 'edit'), 'utf8')).toBe('mine');
  for (const text of [current.describe, (await call(handle, 'repositories')).text]) {
    expect(text).toContain('was not found');
    expect(text).toContain(`is ready. This checkout started at \`${made.startCommit}\``);
  }
});

test('reconcile a crash after move, then refuse a foreign checkout without changing edits', async () => {
  const { git, prepare, record, call, root } = setup();
  const handle = await prepare();
  const sandbox = handle.sandbox as Sandbox;
  await call(handle, 'acquire', args);
  await sandbox.writeFile('payments/edit', Buffer.from('mine'));
  for (const action of ['prepare', 'acquire']) {
    const interrupted = record();
    interrupted.checkouts.payments.state = 'acquiring';
    delete interrupted.checkouts.payments.acquiredAt;
    writeFileSync(file(root), JSON.stringify(interrupted));
    if (action === 'prepare') await prepare();
    else expect((await call(handle, 'acquire', args)).text).toContain('already checked out');
    expect(record().checkouts.payments.state).toBe('ready');
  }
  rmSync(join(at(root), 'work', 'payments', '.git', 'fyllo-checkout.json'));
  expect((await prepare()).describe).toContain("not this Ticket's checkout");
  await expect(git.push(t, { ...args, sandbox, signal })).rejects.toMatchObject({
    code: 'no_checkout',
  });
  expect(Buffer.from(await sandbox.readFile('payments/edit')).toString()).toBe('mine');
  expect(record().losses).toEqual([]);
});

test('push detects a missing directory and recovery continues from the last push', async () => {
  const { git, prepare, record, call, root } = setup({ checkout: ['payments'] });
  const handle = await prepare();
  await call(handle, 'exec', {
    command: 'echo change >> README.md && git commit -am fix',
    cwd: 'payments',
  });
  const push = () => git.push(t, { ...args, sandbox: handle.sandbox as Sandbox, signal });
  const { commit } = await push();
  rmSync(join(at(root), 'work', 'payments'), { recursive: true });
  await expect(push()).rejects.toMatchObject({ code: 'no_checkout' });
  await prepare();
  expect(record().losses[0].repositories).toEqual([{ name: 'payments', lastKnownCommit: commit }]);
  expect(record().checkouts.payments).toMatchObject({ startedFrom: 'branch', startCommit: commit });
});

test('probe failures leave no facts behind', async () => {
  const { git, prepare, record, call } = setup({ checkout: ['payments'] });
  const handle = await prepare();
  const original = record();
  const base = handle.sandbox as Sandbox;
  for (const mode of ['read', 'timeout', '127']) {
    const sandbox: Sandbox = {
      ...base,
      async readFile() {
        throw Object.assign(new Error('probe failed'), {
          code: mode === 'read' ? 'EIO' : 'ENOENT',
        });
      },
      async exec() {
        return {
          exitCode: mode === '127' ? 127 : 1,
          stopped: mode === 'timeout' ? 'timeout' : undefined,
          output: 'probe failed',
          totalChars: 12,
          durationMs: 1,
          signal: null,
        };
      },
    };
    await expect(git.prepare(t, { sandbox, signal })).rejects.toThrow('probe failed');
    expect(await call({ ...handle, sandbox }, 'repositories')).toMatchObject({
      isError: true,
      text: expect.stringContaining('probe failed'),
    });
    expect(record()).toEqual(original);
  }
});

test.each(['missing', 'moved', 'probe'])('verify mv independently of exit: %s', async (mode) => {
  const { prepare, record, call } = setup();
  const handle = await prepare();
  const base = handle.sandbox as Sandbox;
  let moves = 0;
  let failRead = false;
  const sandbox: Sandbox = {
    ...base,
    async exec(argv, opts) {
      if (argv[0] !== 'mv' || moves++) return base.exec(argv, opts);
      if (mode !== 'missing') await base.exec(argv, opts);
      failRead = mode === 'probe';
      return {
        exitCode: failRead ? 0 : 1,
        output: 'move failed',
        totalChars: 11,
        durationMs: 1,
        signal: null,
      };
    },
    async readFile(path, opts) {
      if (failRead) {
        failRead = false;
        throw new Error('final read failed');
      }
      return base.readFile(path, opts);
    },
  };
  const run = () => call({ ...handle, sandbox }, 'acquire', args);
  const result = await run();
  if (mode === 'moved') expect(result.text).toContain('Checked out');
  else {
    expect(result.text).toContain(mode === 'probe' ? 'final read failed' : 'move failed');
    expect(record().checkouts.payments.state).toBe('acquiring');
    expect((await run()).isError).toBeUndefined();
  }
  expect(moves).toBe(mode === 'missing' ? 2 : 1);
  expect(record().checkouts.payments.state).toBe('ready');
  expect(record().losses).toEqual([]);
});
