import type { TicketInfo } from '@fyllo-agent/core';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  SANDBOX_OUTPUT_MAX,
  type SandboxBackend,
  type SandboxedWorkspace,
  withSandbox,
} from '../index.js';

interface Fixture {
  backend: SandboxBackend;
  cleanup?(): Promise<void>;
}
const ticket: TicketInfo = {
  id: 'contract',
  shortName: 'sandbox-contract',
  title: 'Contract',
  playbook: 'contract',
  playbookVersion: 1,
  status: 'open',
  stage: 'start',
  data: {},
};
const signal = new AbortController().signal;
const run = { signal, timeoutMs: 5000 };
const bytes = Uint8Array.of(0, 255, 128, 42);

export function sandboxBackendContract(name: string, create: () => Promise<Fixture>) {
  describe(name, () => {
    let backend: SandboxBackend;
    beforeEach(async () => {
      const fixture = await create();
      backend = fixture.backend;
      return () => fixture.cleanup?.();
    });
    const acquire = () => backend.acquire(ticket, signal);
    test('reacquire and keep preserve files; destroy starts empty', async () => {
      for (const mode of ['keep', 'destroy', 'destroy'] as const)
        await backend.release(ticket, mode);
      await (await acquire()).writeFile('a/b', bytes);
      expect(Array.from(await (await acquire()).readFile('a/b'))).toEqual([...bytes]);
      await backend.release(ticket, 'keep');
      expect(Array.from(await (await acquire()).readFile('a/b'))).toEqual([...bytes]);
      await backend.release(ticket, 'destroy');
      await expect((await acquire()).readFile('a/b')).rejects.toMatchObject({ code: 'ENOENT' });
    });
    test('file replacement, relative paths and argv without a shell', async () => {
      const s = await acquire();
      await s.writeFile('dir/a', bytes);
      await s.writeFile('dir/a', Buffer.from('changed'));
      expect((await s.exec(['cat', 'a'], { ...run, cwd: 'dir' })).output).toBe('changed');
      expect((await s.exec(['printf', '%s', '$HOME;'], run)).output).toBe('$HOME;');
      for (const path of ['/absolute', 'a/../../outside']) {
        await expect(s.readFile(path)).rejects.toMatchObject({ code: 'EINVAL' });
        await expect(s.writeFile(path, bytes)).rejects.toMatchObject({ code: 'EINVAL' });
        await expect(s.exec(['pwd'], { ...run, cwd: path })).rejects.toMatchObject({
          code: 'EINVAL',
        });
      }
    });
    test('explicit environment and failures', async () => {
      const s = await acquire();
      process.env.FYLLO_CONTRACT_SECRET = 'hidden';
      try {
        const result = await s.exec(
          ['sh', '-c', 'printf "%s" "$ADDED$FYLLO_CONTRACT_SECRET"; exit 3'],
          { ...run, env: { ADDED: 'yes' } },
        );
        expect(result).toMatchObject({ exitCode: 3, output: 'yes' });
      } finally {
        delete process.env.FYLLO_CONTRACT_SECRET;
      }
      expect(await s.exec(['fyllo-nonexistent-program'], run)).toMatchObject({
        exitCode: 127,
        output: expect.stringMatching(/.+/),
      });
    });
    test.each(['timeout', 'aborted', 'exit'] as const)('no child survives %s', async (reason) => {
      const s = await acquire();
      const command = [
        'sh',
        '-c',
        `sleep 30 & echo $! > pid; ${reason === 'exit' ? 'exit' : 'wait'}`,
      ];
      const result = await s.exec(command, {
        timeoutMs: reason === 'timeout' ? 500 : 5000,
        signal: reason === 'aborted' ? AbortSignal.timeout(500) : signal,
      });
      expect(result.stopped).toBe(reason === 'exit' ? undefined : reason);
      expect((await s.exec(['sh', '-c', 'pid=$(cat pid) && ! kill -0 "$pid"'], run)).exitCode).toBe(
        0,
      );
    });
    test('long output retains both ends and the full count', async () => {
      const n = SANDBOX_OUTPUT_MAX + 100;
      const result = await (await acquire()).exec(['sh', '-c', `printf "A%0${n}dZ" 0`], run);
      expect(result.totalChars).toBe(n + 2);
      expect(result.output).toMatch(/^A0+\n… \(\d+ characters cut\) …\n0+Z$/);
    });
  });
}

export function sandboxedWorkspaceContract(
  name: string,
  create: () => Promise<Fixture & { workspace: SandboxedWorkspace }>,
) {
  test(name, async () => {
    const fixture = await create();
    const provider = withSandbox(fixture.backend, fixture.workspace, { kind: name });
    try {
      await provider.release(ticket, 'destroy');
      const first = await provider.prepare(ticket, signal);
      await first.sandbox?.writeFile('contract-marker', bytes);
      for (const mode of [undefined, 'keep'] as const) {
        if (mode) await provider.release(ticket, mode);
        const next = await provider.prepare(ticket, signal);
        expect(next.id).toBe(first.id);
        expect(Array.from((await next.sandbox?.readFile('contract-marker')) as Uint8Array)).toEqual(
          [...bytes],
        );
      }
      await provider.release(ticket, 'destroy');
      const fresh = await provider.prepare(ticket, signal);
      await expect(fresh.sandbox?.readFile('contract-marker')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await fixture.cleanup?.();
    }
  });
}
