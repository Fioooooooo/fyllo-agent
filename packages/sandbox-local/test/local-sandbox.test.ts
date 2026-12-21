import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TicketInfo } from '@fyllo-agent/core';
import { withSandbox } from '@fyllo-agent/core';
import type { SandboxedWorkspace } from '@fyllo-agent/core/spi';
import { sandboxBackendContract } from '@fyllo-agent/testing/contract';
import { expect, test } from 'vitest';
import { localSandbox, SANDBOX_OUTPUT_MAX } from '../src/index.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'fyllo-sandbox-'));
  return {
    root,
    backend: localSandbox({ root }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
sandboxBackendContract('localSandbox', fixture);
const ticket = { shortName: 'test' } as TicketInfo;
const signal = new AbortController().signal;
const run = { signal, timeoutMs: 5000 };
test('acquire reuses preexisting files', async ({ onTestFinished }) => {
  const { root, backend, cleanup } = await fixture();
  onTestFinished(cleanup);
  const work = join(root, 'test', 'work');
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'a'), 'saved');
  expect(Buffer.from(await (await backend.acquire(ticket, signal)).readFile('a')).toString()).toBe(
    'saved',
  );
});
test('withSandbox composes without owning state or wrapping errors', async ({ onTestFinished }) => {
  const { backend, cleanup } = await fixture();
  onTestFinished(cleanup);
  const sandbox = await backend.acquire(ticket, signal);
  const calls: string[] = [];
  const inner: SandboxedWorkspace = {
    tools: [],
    async prepare(_, ctx) {
      calls.push('prepare');
      expect(ctx.sandbox).toBe(sandbox);
      return { id: 'x', env: {}, describe: 'work' };
    },
    async release(_, mode) {
      calls.push(`inner ${mode}`);
    },
  };
  const provider = withSandbox(
    {
      async acquire() {
        calls.push('acquire');
        return sandbox;
      },
      async release(_, mode) {
        calls.push(`backend ${mode}`);
      },
    },
    inner,
    { kind: 'test' },
  );
  expect(provider.kind).toBe('test');
  expect(provider.tools).toBe(inner.tools);
  expect((await provider.prepare(ticket, signal)).sandbox).toBe(sandbox);
  await provider.release(ticket, 'keep');
  expect(calls).toEqual(['acquire', 'prepare', 'inner keep', 'backend keep']);
  const failure = new Error('failed');
  inner.prepare = async () => {
    throw failure;
  };
  await expect(provider.prepare(ticket, signal)).rejects.toBe(failure);
  expect(calls.at(-1)).toBe('acquire');
});

test('long output retains both ends and the full count', async ({ onTestFinished }) => {
  const { root, cleanup } = await fixture();
  onTestFinished(cleanup);
  const n = SANDBOX_OUTPUT_MAX + 100;
  const result = await (await localSandbox({ root }).acquire(ticket, signal)).exec(
    ['sh', '-c', `printf "A%0${n}dZ" 0`],
    run,
  );
  expect(result.totalChars).toBe(n + 2);
  expect(result.output).toMatch(/^A0+\n… \(\d+ characters cut\) …\n0+Z$/);
});
