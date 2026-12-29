import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TicketInfo, withSandbox } from '@fyllo-agent/core';
import type { CredentialRequest, SandboxBackend, SandboxedWorkspace } from '@fyllo-agent/core/spi';
import { beforeEach, describe, expect, expectTypeOf, test } from 'vitest';

/** What a contract test gets: a backend, and how to clean up after it. */
export interface SandboxBackendFixture {
  backend: SandboxBackend;
  /** Methods enabled on this fixture. Defaults to both when withCredentials is present. */
  credentialTypes?: readonly CredentialRequest['type'][];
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

export function sandboxBackendContract(name: string, create: () => Promise<SandboxBackendFixture>) {
  describe(name, () => {
    let backend: SandboxBackend;
    let credentialTypes: readonly CredentialRequest['type'][];
    beforeEach(async () => {
      const fixture = await create();
      backend = fixture.backend;
      credentialTypes = fixture.credentialTypes ?? ['https', 'ssh'];
      return () => fixture.cleanup?.();
    });
    const acquire = () => backend.acquire(ticket, signal);
    test('optional credentials: typed bindings, cancellation and a command inside use', async ({
      onTestFinished,
    }) => {
      const s = await acquire();
      const withCredentials = s.withCredentials?.bind(s);
      if (!withCredentials) return;
      const checkCancellation = async (request: CredentialRequest) => {
        const cancelled = AbortSignal.abort(new Error('cancelled'));
        const skipped = await withCredentials(
          request,
          { signal: cancelled },
          async () => 'unexpected',
        );
        expect(skipped.operation).toEqual({ status: 'notStarted', error: cancelled.reason });
        expect(skipped.cleanup.status).toBe('completed');
      };
      const success = {
        operation: { status: 'returned', value: true },
        cleanup: { status: 'completed' },
      };

      if (credentialTypes.includes('https')) {
        const https = {
          type: 'https',
          origin: 'https://git.example.com',
          auth: { type: 'basic', username: 'alice', password: 'example' },
        } as const;
        await checkCancellation(https);
        const result = await withCredentials(https, { signal }, async (binding) => {
          expectTypeOf(binding).toEqualTypeOf<{ type: 'https'; authorization: string }>();
          return binding.type === 'https' && binding.authorization.startsWith('Basic ');
        });
        expect(result).toEqual(success);
      }
      if (credentialTypes.includes('ssh')) {
        const dir = await mkdtemp(join(tmpdir(), 'fyllo-key-'));
        onTestFinished(() => rm(dir, { recursive: true, force: true }));
        const path = join(dir, 'identity');
        await writeFile(path, 'test key');
        const ssh = { type: 'ssh', auth: { type: 'privateKey', path } } as const;
        await checkCancellation(ssh);
        const result = await withCredentials(ssh, { signal }, async (binding) => {
          expectTypeOf(binding).toEqualTypeOf<{ type: 'ssh'; identityFile: string }>();
          const { identityFile } = binding;
          const read = await s.exec(['cat', identityFile], run);
          return (
            identityFile.startsWith('/') && identityFile !== path && read.output === 'test key'
          );
        });
        expect(result).toEqual(success);
      }
    });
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
    test('file replacement and argv without a shell', async () => {
      const s = await acquire();
      await s.writeFile('dir/a', bytes);
      await s.writeFile('dir/a', Buffer.from('changed'));
      expect((await s.exec(['cat', 'a'], { ...run, cwd: 'dir' })).output).toBe('changed');
      expect((await s.exec(['printf', '%s', '$HOME;'], run)).output).toBe('$HOME;');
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
  });
}

export function sandboxedWorkspaceContract(
  name: string,
  create: () => Promise<SandboxBackendFixture & { workspace: SandboxedWorkspace }>,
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
