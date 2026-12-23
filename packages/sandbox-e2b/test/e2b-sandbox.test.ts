import type { TicketInfo } from '@fyllo-agent/core';
import { sandboxBackendContract } from '@fyllo-agent/testing/contract';
import { afterEach, expect, test, vi } from 'vitest';
import { e2bSandbox } from '../src/index.js';
import { FakeSandbox, freezeList, removeSandboxes, sandboxes } from './helpers/fake-sandbox.js';

vi.mock('e2b', async (importOriginal) => ({
  ...(await importOriginal<typeof import('e2b')>()),
  Sandbox: (await import('./helpers/fake-sandbox.js')).FakeSandbox,
}));

const options = { apiKey: 'key', template: 'node' };
const ticket = (id: string) => ({ id }) as TicketInfo;
const signal = new AbortController().signal;

afterEach(removeSandboxes);
sandboxBackendContract('e2bSandbox', async () => ({ backend: e2bSandbox(options) }));

test('options select the cloud, the template and the time limit', async () => {
  await e2bSandbox(options).acquire(ticket('a'), signal);
  const custom = { ...options, domain: 'sandbox.example.com', timeoutMs: 1000 };
  await e2bSandbox(custom).acquire(ticket('b'), signal);
  const lifecycle = { onTimeout: 'pause' };
  expect([...sandboxes.values()]).toMatchObject([
    {
      template: 'node',
      options: { apiKey: 'key', domain: 'e2b.app', timeoutMs: 300_000, lifecycle },
    },
    { template: 'node', options: { domain: 'sandbox.example.com', timeoutMs: 1000, lifecycle } },
  ]);
});

test('keep pauses the sandbox, and the next call resumes it', async () => {
  const backend = e2bSandbox({ ...options, timeoutMs: 1000 });
  const sandbox = await backend.acquire(ticket('a'), signal);
  const [remote] = sandboxes.values();
  await backend.release(ticket('a'), 'keep');
  expect(remote?.state).toBe('paused');
  expect(await sandbox.exec(['echo', 'awake'], { signal, timeoutMs: 5000 })).toMatchObject({
    exitCode: 0,
    output: 'awake\n',
  });
  expect(remote?.timeoutMs).toBe(6000);
});

test('a stale list neither duplicates a sandbox nor brings a deleted one back', async () => {
  const backend = e2bSandbox(options);
  freezeList();
  await backend.acquire(ticket('a'), signal);
  await backend.acquire(ticket('a'), signal);
  const [first, ...others] = sandboxes.keys();
  expect(others).toEqual([]);
  freezeList();
  await backend.release(ticket('a'), 'destroy');
  await backend.acquire(ticket('a'), signal);
  expect([...sandboxes.keys()]).not.toContain(first);
});

test('a sandbox deleted in the cloud is replaced, and release succeeds', async () => {
  const backend = e2bSandbox(options);
  await backend.acquire(ticket('a'), signal);
  const [id] = sandboxes.keys();
  await FakeSandbox.kill(id as string);
  await backend.release(ticket('a'), 'keep');
  await backend.acquire(ticket('a'), signal);
  expect(sandboxes.size).toBe(1);
});

test('stderr is in the output, and a stopped command reports its signal', async () => {
  const sandbox = await e2bSandbox(options).acquire(ticket('a'), signal);
  const result = await sandbox.exec(['sh', '-c', 'echo out; echo err >&2; sleep 30'], {
    signal,
    timeoutMs: 300,
  });
  expect(result).toMatchObject({
    exitCode: null,
    signal: 'SIGTERM',
    stopped: 'timeout',
    output: 'out\nerr\n',
    totalChars: 8,
  });
});
