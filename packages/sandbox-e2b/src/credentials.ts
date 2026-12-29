import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CredentialBinding, CredentialResult, Sandbox } from '@fyllo-agent/core/spi';
import type { ConnectionOpts, Sandbox as RemoteSandbox } from 'e2b';
import { inTurn } from './credential-queue.js';
import { type CleanupStep, cleanup, setupSignal, type Wake } from './credential-steps.js';
import type { E2bSandboxOptions } from './e2b-sandbox.js';
import { prepareHttps, restoreEgress } from './egress.js';

const shell = ['/bin/sh', '-c'];
const sshPrefix = '.fyllo-ssh-';

function removeSsh(remote: RemoteSandbox, dir?: string): CleanupStep {
  // Recovery owns only the reserved directories next to work/, never files in the checkout.
  const command = dir
    ? `rm -rf ${dir}`
    : `for dir in ${sshPrefix}*; do [ -d "$dir" ] || continue; rm -rf "$dir" || exit 1; done`;
  return {
    action: 'Remove temporary SSH directory',
    needsSandbox: true,
    run: (signal) => remote.commands.run(command, { shell, signal }),
  };
}

/** Called under the credential lock on a freshly reconnected sandbox. */
export async function recoverCredentials(
  remote: RemoteSandbox,
  enabled: E2bSandboxOptions['credentials'],
) {
  const steps: CleanupStep[] = [];
  if (enabled?.https === 'egress') steps.push(restoreEgress(remote));
  if (enabled?.ssh === 'temporaryFile') steps.push(removeSsh(remote));
  const result = await cleanup(steps);
  if (result.status === 'failed') throw result.error;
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
  const dir = `${sshPrefix}${randomUUID()}`;
  const file = `${dir}/identity`;
  const mkdir = { shell, signal: setupSignal(signal) };
  steps.push(removeSsh(remote, dir));
  try {
    await remote.commands.run(`umask 077; mkdir ${dir} && : > ${file}`, mkdir);
    await remote.files.write(file, new Blob([new Uint8Array(key)]), {
      signal: setupSignal(signal),
    });
    // An upload can replace the inode. Set the mode again before handing it to ssh.
    const { stdout } = await remote.commands.run(`chmod 600 ${file} && pwd -P`, {
      shell,
      signal: setupSignal(signal),
    });
    return { type: 'ssh', identityFile: `${stdout.trimEnd()}/${file}` };
  } catch {
    throw new Error('Cannot stage the temporary SSH private key');
  }
}

export function credentialsOn(
  remote: RemoteSandbox,
  connection: ConnectionOpts,
  enabled: E2bSandboxOptions['credentials'],
  wake: Wake,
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
          ? await prepareHttps(remote, connection, request, signal, steps)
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
        cleaned = await cleanup(steps, wake);
      }
      return { operation, cleanup: cleaned };
    });
}
