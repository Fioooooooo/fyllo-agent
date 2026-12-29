import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CredentialBinding, CredentialResult, Sandbox } from '@fyllo-agent/core/spi';
import type { ConnectionOpts, Sandbox as RemoteSandbox } from 'e2b';
import { inTurn } from './credential-queue.js';
import type { E2bSandboxOptions } from './e2b-sandbox.js';
import { type Egress, prepareHttps } from './egress.js';

export interface CleanupStep {
  action: string;
  run(signal: AbortSignal): Promise<unknown>;
}

async function cleanup(steps: CleanupStep[]): Promise<CredentialResult<unknown>['cleanup']> {
  const failures: string[] = [];
  for (const step of steps.reverse()) {
    // A stuck restore must not consume the time for destroying the Secret.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const { signal } = controller;
    try {
      const deadline = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      await Promise.race([step.run(signal), deadline]);
    } catch {
      failures.push(`${step.action} ${signal.aborted ? 'timed out' : 'failed'}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return failures.length
    ? { status: 'failed', error: new Error(failures.join('; ')) }
    : { status: 'completed' };
}

async function prepareSsh(
  remote: RemoteSandbox,
  path: string,
  signal: AbortSignal,
  steps: CleanupStep[],
): Promise<Extract<CredentialBinding, { type: 'ssh' }>> {
  const key = await readFile(path, { signal }).catch(() => {
    throw new Error('Cannot read the host SSH private key');
  });
  // A sibling of work/, named before mkdir so even a lost reply can be cleaned up.
  const dir = `.fyllo-ssh-${randomUUID()}`;
  const file = `${dir}/identity`;
  const shell = ['/bin/sh', '-c'];
  steps.push({
    action: 'Remove temporary SSH directory',
    run: (signal) => remote.commands.run(`rm -rf ${dir}`, { shell, signal }),
  });
  try {
    await remote.commands.run(`umask 077; mkdir ${dir} && : > ${file}`, { shell, signal });
    signal.throwIfAborted();
    await remote.files.write(file, new Blob([new Uint8Array(key)]), { signal });
    // An upload can replace the inode. Set the mode again before handing it to ssh.
    const { stdout } = await remote.commands.run(`chmod 600 ${file} && pwd -P`, { shell, signal });
    return { type: 'ssh', identityFile: `${stdout.trimEnd()}/${file}` };
  } catch {
    throw new Error('Cannot stage the temporary SSH private key');
  }
}

export function credentialsOn(
  remote: RemoteSandbox,
  connection: ConnectionOpts,
  enabled: E2bSandboxOptions['credentials'],
  egress: Egress | undefined,
  wake: (extraMs: number, signal: AbortSignal) => Promise<RemoteSandbox>,
): NonNullable<Sandbox['withCredentials']> {
  return (request, { signal }, use) =>
    inTurn(remote.sandboxId, signal, async () => {
      const steps: CleanupStep[] = [];
      let operation: CredentialResult<Awaited<ReturnType<typeof use>>>['operation'];
      let cleaned: CredentialResult<unknown>['cleanup'];
      try {
        const https = request.type === 'https';
        if (https ? enabled?.https !== 'egress' : enabled?.ssh !== 'temporaryFile') {
          throw new Error('Requested sandbox credentials are not enabled');
        }
        await wake(0, signal).catch(() => {
          throw new Error('Cannot resume the sandbox for credentials');
        });
        signal.throwIfAborted();
        const binding = https
          ? await prepareHttps(remote, connection, egress, request, signal, steps)
          : await prepareSsh(remote, request.auth.path, signal, steps);
        signal.throwIfAborted();
        try {
          // The branches above select the binding by request.type, which TS cannot narrow for R.
          const value = await use(binding as Parameters<typeof use>[0]);
          operation = { status: 'returned', value };
        } catch (error) {
          operation = { status: 'threw', error };
        }
      } catch (error) {
        operation = { status: 'notStarted', error: signal.aborted ? signal.reason : error };
      } finally {
        cleaned = await cleanup(steps);
      }
      return { operation, cleanup: cleaned };
    });
}
