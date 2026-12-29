import './helpers/mock-e2b.js';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { TicketInfo } from '@fyllo-agent/core';
import { Secret } from 'e2b';
import { assert, expect, test, vi } from 'vitest';
import { type E2bSandboxOptions, e2bSandbox } from '../src/index.js';
import { FakeSandbox, sandboxes } from './helpers/fake-sandbox.js';
import { secretInfo } from './helpers/mock-e2b.js';

const ticket = { id: 'a' } as TicketInfo;
const signal = new AbortController().signal;
const run = { signal, timeoutMs: 5000 };
const connection = { apiKey: 'test-key', domain: 'cloud.example.com' };
const options = { ...connection, template: 'node' };
const host = 'git.example.com';
const https = {
  type: 'https',
  origin: `https://${host}`,
  auth: { type: 'basic', username: 'alice', password: 'test-password' },
} as const;
const ssh = (path: string) => ({ type: 'ssh', auth: { type: 'privateKey', path } }) as const;
const encoded = Buffer.from('alice:test-password').toString('base64');

async function hostKey(remote: FakeSandbox) {
  const path = join(remote.home, 'host-key');
  await writeFile(path, 'test key');
  return ssh(path);
}

async function setup(credentials: E2bSandboxOptions['credentials'] = ['https', 'ssh']) {
  const backend = e2bSandbox({ ...options, credentials });
  const sandbox = await backend.acquire(ticket, signal);
  const [remote] = sandboxes.values();
  assert(remote && sandbox.withCredentials);
  return { backend, remote, sandbox, withCredentials: sandbox.withCredentials };
}

test('a restarted backend clears stale credentials and can use HTTPS on the same sandbox', async () => {
  const { remote } = await setup();
  await remote.files.write('.fyllo-ssh-leftover/identity', new Blob(['test key']));
  await remote.files.write('.fyllo-ssh-config', new Blob(['keep']));
  await remote.files.write('work/marker', new Blob(['keep']));
  remote.network = { rules: { [host]: [{ transform: { headers: { Authorization: 'stale' } } }] } };

  const restarted = await setup();
  expect(sandboxes.size).toBe(1);
  expect(await readdir(remote.home)).toEqual(['.fyllo-ssh-config', 'work']);
  expect(await restarted.sandbox.readFile('marker')).toEqual(Buffer.from('keep'));
  expect(remote.network).toStrictEqual({});
  expect(await restarted.withCredentials(https, { signal }, async () => true)).toEqual({
    operation: { status: 'returned', value: true },
    cleanup: { status: 'completed' },
  });
});

test.each(['ssh', 'https'] as const)(
  'reacquire only cleans the enabled %s mechanism',
  async (type) => {
    const { remote, backend } = await setup([type]);
    await remote.files.write('.fyllo-ssh-leftover/identity', new Blob(['test key']));
    remote.network = { rules: { [host]: [{ transform: {} }] } };
    await backend.acquire(ticket, signal);
    expect((await readdir(remote.home)).includes('.fyllo-ssh-leftover')).toBe(type !== 'ssh');
    expect(Boolean(remote.network.rules)).toBe(type !== 'https');
  },
);

test.each(['ssh', 'https'] as const)(
  'failed %s recovery rejects acquire but attempts both steps',
  async (type) => {
    const { remote, backend } = await setup();
    const reset = vi.spyOn(remote, 'updateNetwork');
    const remove = vi.spyOn(remote.commands, 'run');
    const error = new Error('private response');
    if (type === 'ssh') remove.mockRejectedValueOnce(error);
    else reset.mockRejectedValue(error);
    await expect(backend.acquire(ticket, signal)).rejects.toThrow(
      type === 'ssh'
        ? /^Remove temporary SSH directory failed$/
        : /^Restore sandbox egress failed$/,
    );
    expect(reset).toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
  },
);

test('reacquire waits for the active key and its cleanup before recovery', async () => {
  const { remote, backend, withCredentials } = await setup();
  const reset = vi.spyOn(remote, 'updateNetwork');
  let next!: Promise<unknown>;
  const result = await withCredentials(
    await hostKey(remote),
    { signal },
    async ({ identityFile }) => {
      next = backend.acquire(ticket, signal);
      await setImmediate();
      expect(reset).not.toHaveBeenCalled();
      return readFile(identityFile, 'utf8');
    },
  );
  await next;
  expect(result).toEqual({
    operation: { status: 'returned', value: 'test key' },
    cleanup: { status: 'completed' },
  });
  expect(reset).toHaveBeenCalledOnce();
  expect(await readdir(remote.home)).toEqual(['host-key', 'work']);
});

test('cancelling a queued acquire does not reset an active HTTPS rule', async () => {
  const { remote, backend, withCredentials } = await setup();
  const controller = new AbortController();
  const result = await withCredentials(https, { signal }, async () => {
    const pending = backend.acquire(ticket, controller.signal);
    await setImmediate();
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    return Boolean(remote.network.rules);
  });
  expect(result.operation).toEqual({ status: 'returned', value: true });
});

test('each mechanism needs explicit opt-in', async () => {
  const { withCredentials, remote } = await setup([]);
  const use = vi.fn(async () => true);
  for (const request of [https, ssh('unused')]) {
    const result = await withCredentials(request, { signal }, use);
    expect(result.operation.status).toBe('notStarted');
    expect(result.cleanup.status).toBe('completed');
  }
  expect(use).not.toHaveBeenCalled();
  expect(Secret.create).not.toHaveBeenCalled();
  expect(await readdir(remote.home)).toEqual(['work']);
});

test.each([
  'https://git.example.com:8443',
  'http://git.example.com',
  'https://*.example.com',
  'https://127.0.0.1',
  'https://git.example.com/repo',
  'https://alice@git.example.com',
])('rejects a non-origin or unsafe rule target: %s', async (origin) => {
  const { withCredentials } = await setup();
  const { operation } = await withCredentials({ ...https, origin }, { signal }, async () => true);
  expect(operation.status).toBe('notStarted');
  expect(Secret.create).not.toHaveBeenCalled();
});

test('install just the exact-host rule and pass the placeholder only to the explicit command', async () => {
  const { sandbox, remote, withCredentials } = await setup();
  const secret = secretInfo('test');
  vi.mocked(Secret.create).mockResolvedValue(secret);
  const authorization = `Basic ${secret.placeholder}`;
  const result = await withCredentials(https, { signal }, async (binding) => {
    expect(binding.authorization).toBe(authorization);
    expect(remote.network).toStrictEqual({
      rules: { [host]: [{ transform: { headers: { Authorization: authorization } } }] },
    });
    const command = ['sh', '-c', 'printf %s "$HEADER"'];
    const explicit = await sandbox.exec(command, {
      ...run,
      env: { HEADER: binding.authorization },
    });
    expect(explicit.output).toBe(authorization);
    expect((await sandbox.exec(['env'], run)).output).not.toContain(authorization);
    return true;
  });
  expect(result.operation).toEqual({ status: 'returned', value: true });
  expect(Secret.create).toHaveBeenCalledWith(expect.any(String), encoded, {
    ...connection,
    randomizedPlaceholder: true,
    signal: expect.any(AbortSignal),
  });
  expect(remote.network).toStrictEqual({});
  expect(Secret.destroy).toHaveBeenCalledWith(
    vi.mocked(Secret.create).mock.calls[0]?.[0],
    expect.objectContaining(connection),
  );
});

test.each([false, undefined])(
  'requires confirmed randomization, got %s',
  async (randomizedPlaceholder) => {
    const { withCredentials, remote } = await setup();
    vi.mocked(Secret.create).mockResolvedValue({ ...secretInfo('test'), randomizedPlaceholder });
    const result = await withCredentials(https, { signal }, async () => true);
    expect(result.operation.status).toBe('notStarted');
    expect(Secret.destroy).toHaveBeenCalledOnce();
    expect(remote.network).toEqual({});
  },
);

test('clean up by name after a lost create reply; a missing Secret needs no cleanup', async () => {
  const { withCredentials } = await setup();
  const cause = new Error('lost reply');
  vi.mocked(Secret.create).mockRejectedValue(cause);
  vi.mocked(Secret.destroy).mockResolvedValue(false);
  const { operation, cleanup } = await withCredentials(https, { signal }, async () => true);
  const name = vi.mocked(Secret.create).mock.calls[0]?.[0];
  expect(name).toMatch(/^fyllo-/);
  expect(Secret.destroy).toHaveBeenCalledWith(name, expect.objectContaining(connection));
  expect(operation).toMatchObject({
    status: 'notStarted',
    error: { message: 'Cannot create the temporary Secret', cause },
  });
  expect(cleanup.status).toBe('completed');
});

for (const status of ['notStarted', 'returned', 'threw'] as const) {
  test.each(['completed', 'failed'] as const)(
    `${status} + %s: preserve the operation independently of cleanup`,
    async (cleanup) => {
      const { remote, withCredentials } = await setup();
      if (status === 'notStarted') {
        const install = remote.updateNetwork.bind(remote);
        vi.spyOn(remote, 'updateNetwork').mockImplementationOnce(async (...args) => {
          await install(...args);
          throw new Error('lost reply');
        });
      }
      const cause = new Error('deletion failed');
      if (cleanup === 'failed') vi.mocked(Secret.destroy).mockRejectedValue(cause);
      const error = new Error('callback');
      const value = { exitCode: 3 };
      const use = vi.fn(async () => {
        if (status === 'threw') throw error;
        return value;
      });
      const result = await withCredentials(https, { signal }, use);
      expect(use).toHaveBeenCalledTimes(status === 'notStarted' ? 0 : 1);
      expect(result.operation.status).toBe(status);
      if (result.operation.status === 'returned') expect(result.operation.value).toBe(value);
      if (result.operation.status === 'threw') expect(result.operation.error).toBe(error);
      expect(remote.network).toStrictEqual({});
      expect(result.cleanup.status).toBe(cleanup);
      if (result.cleanup.status === 'failed') expect(result.cleanup.error.cause).toBe(cause);
    },
  );
}

test('a failed restore retries once within the same cleanup deadline', async () => {
  const { remote, withCredentials } = await setup();
  vi.mocked(Secret.destroy).mockImplementationOnce(async () => {
    expect(remote.network).toStrictEqual({});
    return true;
  });
  const result = await withCredentials(https, { signal }, async () => {
    vi.spyOn(remote, 'updateNetwork').mockRejectedValueOnce(new Error('policy not saved'));
    return true;
  });
  expect(result.cleanup.status).toBe('completed');
  const reset = vi.mocked(remote.updateNetwork);
  expect(reset).toHaveBeenCalledTimes(2);
  expect(reset.mock.calls[1]?.[1].signal).toBe(reset.mock.calls[0]?.[1].signal);
  expect(remote.network.rules).toBeUndefined();
  expect(Secret.destroy).toHaveBeenCalledOnce();
});

test('abort during installation skips use and cleans up with independent signals', async () => {
  const { remote, withCredentials } = await setup();
  const controller = new AbortController();
  const install = remote.updateNetwork.bind(remote);
  vi.spyOn(remote, 'updateNetwork').mockImplementationOnce(async (...args) => {
    controller.abort();
    await install(...args);
  });
  const use = vi.fn(async () => true);
  const result = await withCredentials(https, { signal: controller.signal }, use);
  expect(use).not.toHaveBeenCalled();
  expect(vi.mocked(remote.updateNetwork).mock.calls[0]?.[1].signal.aborted).toBe(false);
  expect(result.operation).toEqual({ status: 'notStarted', error: controller.signal.reason });
  expect(result.cleanup.status).toBe('completed');
  expect(remote.network.rules).toBeUndefined();
  expect(vi.mocked(Secret.destroy).mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
});

test('a stuck restore still gives deletion a fresh deadline', async () => {
  const { remote, withCredentials } = await setup();
  const timedOut = new AbortController();
  const cause = new Error('deletion failed');
  vi.mocked(Secret.destroy).mockRejectedValueOnce(cause);
  const result = await withCredentials(https, { signal }, async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timedOut.signal);
    vi.spyOn(remote, 'updateNetwork').mockImplementation(() => {
      timedOut.abort();
      return new Promise(() => {});
    });
  });
  assert(result.cleanup.status === 'failed');
  expect(result.cleanup.error.message).toMatch(/Restore.*timed out.*Destroy.*failed/);
  assert(result.cleanup.error instanceof AggregateError);
  expect(result.cleanup.error.errors[1].cause).toBe(cause);
  expect(vi.mocked(Secret.destroy).mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
});

test('two handles serialize through cleanup; waiters can abort and other sandboxes run', async () => {
  const { backend, remote, withCredentials } = await setup();
  const second = await backend.acquire(ticket, signal);
  const other = await backend.acquire({ id: 'b' } as TicketInfo, signal);
  assert(second.withCredentials && other.withCredentials);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(Secret.destroy).mockImplementationOnce(async () => {
    await hold;
    return true;
  });
  const events: string[] = [];
  const first = withCredentials(https, { signal }, async () => {
    events.push('first');
  });
  await vi.waitFor(() => expect(Secret.destroy).toHaveBeenCalledOnce());
  const controller = new AbortController();
  const cancelled = second.withCredentials(https, { signal: controller.signal }, async () => {
    events.push('cancelled');
  });
  const next = second.withCredentials(
    { ...https, auth: { ...https.auth, username: 'bob' } },
    { signal },
    async (binding) => {
      events.push('next');
      return (
        remote.network.rules?.[host]?.[0]?.transform?.headers?.Authorization ===
        binding.authorization
      );
    },
  );
  controller.abort();
  expect((await cancelled).operation).toEqual({
    status: 'notStarted',
    error: controller.signal.reason,
  });
  await other.withCredentials(https, { signal }, async () => {
    events.push('other');
  });
  expect(events).toEqual(['first', 'other']);
  expect(Secret.create).toHaveBeenCalledTimes(2);
  release();
  await first;
  expect((await next).operation).toEqual({ status: 'returned', value: true });
  expect(events).toEqual(['first', 'other', 'next']);
  const calls = vi.mocked(Secret.create).mock.calls;
  expect(calls.map(([, value]) => value)).toEqual([
    encoded,
    encoded,
    Buffer.from('bob:test-password').toString('base64'),
  ]);
  expect(new Set(calls.map(([name]) => name)).size).toBe(3);
});

test('keep waits for key removal before taking the snapshot', async () => {
  const { backend, remote, withCredentials } = await setup();
  const pause = FakeSandbox.pause;
  let snapshot: string[] | undefined;
  vi.spyOn(FakeSandbox, 'pause').mockImplementationOnce(async (id) => {
    await pause(id);
    snapshot = await readdir(remote.home);
  });
  let keep!: Promise<void>;
  const result = await withCredentials(await hostKey(remote), { signal }, async () => {
    keep = backend.release(ticket, 'keep');
    await setImmediate();
    return remote.state;
  });
  await keep;
  expect(result).toEqual({
    operation: { status: 'returned', value: 'running' },
    cleanup: { status: 'completed' },
  });
  expect(snapshot).toEqual(['host-key', 'work']);
  expect(remote.state).toBe('paused');
});

test.each(['ssh', 'https'])('cleanup wakes a sandbox paused during %s use', async (type) => {
  const { remote, withCredentials } = await setup();
  const request = type === 'https' ? https : await hostKey(remote);
  const before = await readdir(remote.home);
  const result = await withCredentials(request, { signal }, async () => {
    remote.state = 'paused';
    return true;
  });
  expect(result).toEqual({
    operation: { status: 'returned', value: true },
    cleanup: { status: 'completed' },
  });
  expect(remote.network.rules).toBeUndefined();
  expect(await readdir(remote.home)).toEqual(before);
});

test('a failed cleanup wake does not prevent Secret destruction', async () => {
  const { remote, withCredentials } = await setup();
  const result = await withCredentials(https, { signal }, async () => {
    vi.spyOn(remote, 'connect').mockRejectedValueOnce(new Error('private response'));
  });
  expect(result.cleanup.status).toBe('failed');
  expect(result.cleanup).toMatchObject({
    error: { message: 'Restore sandbox egress failed', cause: { message: 'private response' } },
  });
  expect(Secret.destroy).toHaveBeenCalledOnce();
});

test.each(['exit', 'timeout', 'aborted'] as const)(
  'SSH modes and removal after %s',
  async (reason) => {
    const { sandbox, remote, withCredentials } = await setup();
    const controller = new AbortController();
    const result = await withCredentials(
      await hostKey(remote),
      { signal: controller.signal },
      async ({ identityFile }) => {
        expect((await stat(dirname(identityFile))).mode & 0o777).toBe(0o700);
        expect((await stat(identityFile)).mode & 0o777).toBe(0o600);
        expect(await readFile(identityFile, 'utf8')).toBe('test key');
        expect(identityFile).not.toContain('/work/');
        if (reason === 'aborted') setTimeout(() => controller.abort(), 100);
        return sandbox.exec(['sh', '-c', reason === 'exit' ? 'exit 3' : 'sleep 20'], {
          signal: controller.signal,
          timeoutMs: reason === 'timeout' ? 100 : 5000,
        });
      },
    );
    expect(result.operation).toMatchObject({
      status: 'returned',
      value: reason === 'exit' ? { exitCode: 3 } : { stopped: reason },
    });
    expect(result.cleanup.status).toBe('completed');
    expect(await readdir(remote.home)).toEqual(['host-key', 'work']);
  },
);

test('a failed upload preserves the cause without copying it into the message', async () => {
  const { remote, withCredentials } = await setup();
  const cause = new Error('private response');
  vi.spyOn(remote.files, 'write').mockRejectedValueOnce(cause);
  const { operation, cleanup } = await withCredentials(
    await hostKey(remote),
    { signal },
    async () => true,
  );
  expect(operation).toMatchObject({
    status: 'notStarted',
    error: { message: 'Cannot stage the temporary SSH private key', cause },
  });
  expect(cleanup.status).toBe('completed');
  expect(await readdir(remote.home)).toEqual(['host-key', 'work']);
});

test('cancelling an upload waits for the remote write before removing the key', async () => {
  const { remote, withCredentials } = await setup();
  const controller = new AbortController();
  const upload = remote.files.write;
  const events: string[] = [];
  const command = remote.commands.run;
  vi.spyOn(remote.commands, 'run').mockImplementation(async (line, options) => {
    if (line.startsWith('rm ')) events.push('cleanup');
    return command(line, options);
  });
  let pending!: Promise<void>;
  vi.spyOn(remote.files, 'write').mockImplementation(async (file, data, options) => {
    controller.abort();
    pending = setImmediate().then(async () => {
      await upload(file, data);
      events.push('written');
    });
    options?.signal?.throwIfAborted();
    await pending;
  });
  const result = await withCredentials(
    await hostKey(remote),
    { signal: controller.signal },
    async () => true,
  );
  await pending;
  expect(events).toEqual(['written', 'cleanup']);
  expect(result.operation).toEqual({ status: 'notStarted', error: controller.signal.reason });
  expect(result.cleanup.status).toBe('completed');
  expect(await readdir(remote.home)).toEqual(['host-key', 'work']);
});
