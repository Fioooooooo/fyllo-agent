import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CredentialRequest, CredentialResult, Sandbox } from '@fyllo-agent/core/spi';
import type { ConnectionOpts, Sandbox as RemoteSandbox } from 'e2b';
import { prepareHttps, restoreEgress } from './egress.js';

type Wake = (extraMs: number, signal: AbortSignal) => Promise<RemoteSandbox>;
type Methods = readonly CredentialRequest['type'][];
const stepMs = 10_000;
const shell = ['/bin/sh', '-c'];
const sshPrefix = '.fyllo-ssh-';

export interface CleanupStep {
  action: string;
  needsSandbox: boolean;
  run(signal: AbortSignal): Promise<unknown>;
}

async function cleanup(
  steps: CleanupStep[],
  wake?: Wake,
): Promise<CredentialResult<unknown>['cleanup']> {
  const failures: Error[] = [];
  for (const step of steps.reverse()) {
    const signal = AbortSignal.timeout(stepMs);
    const run = async () => {
      if (step.needsSandbox && wake) await wake(stepMs, signal);
      await step.run(signal);
    };
    try {
      // Even if a request never settles after abort, attempt the next cleanup step.
      const expired = new Promise<never>((_, reject) => {
        signal.onabort = () => reject(signal.reason);
      });
      await Promise.race([run(), expired]);
    } catch (cause) {
      failures.push(
        new Error(`${step.action} ${signal.aborted ? 'timed out' : 'failed'}`, { cause }),
      );
    }
  }
  const [first] = failures;
  if (!first) return { status: 'completed' };
  const error =
    failures.length === 1
      ? first
      : new AggregateError(failures, failures.map((e) => e.message).join('; '));
  return { status: 'failed', error };
}

function removeSsh(remote: RemoteSandbox, dir?: string): CleanupStep {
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
export async function recoverCredentials(remote: RemoteSandbox, enabled: Methods) {
  const steps: CleanupStep[] = [];
  if (enabled.includes('https')) steps.push(restoreEgress(remote));
  if (enabled.includes('ssh')) steps.push(removeSsh(remote));
  const result = await cleanup(steps);
  if (result.status === 'failed') throw result.error;
}

export function credentialsOn(
  remote: RemoteSandbox,
  connection: ConnectionOpts,
  enabled: Methods,
  wake: Wake,
): NonNullable<Sandbox['withCredentials']> {
  async function prepare(request: CredentialRequest, signal: AbortSignal, steps: CleanupStep[]) {
    if (!enabled.includes(request.type))
      throw new Error('Requested sandbox credentials are not enabled');
    await wake(0, signal).catch((cause) => {
      throw new Error('Cannot resume the sandbox for credentials', { cause });
    });

    // Cancellation stops the next write, not one that the cloud may still be applying.
    const deadline = () => {
      signal.throwIfAborted();
      return AbortSignal.timeout(stepMs);
    };
    if (request.type === 'https') return prepareHttps(remote, connection, request, deadline, steps);

    const key = await readFile(request.auth.path, { signal }).catch((cause) => {
      throw new Error('Cannot read the host SSH private key', { cause });
    });
    const dir = `${sshPrefix}${randomUUID()}`;
    const file = `${dir}/identity`;
    const mkdir = { shell, signal: deadline() };
    steps.push(removeSsh(remote, dir));
    try {
      await remote.commands.run(`umask 077; mkdir ${dir} && : > ${file}`, mkdir);
      await remote.files.write(file, new Blob([new Uint8Array(key)]), { signal: deadline() });
      // The upload can replace the inode, so set the mode again.
      const { stdout } = await remote.commands.run(`chmod 600 ${file} && pwd -P`, {
        shell,
        signal: deadline(),
      });
      return { type: 'ssh', identityFile: `${stdout.trimEnd()}/${file}` } as const;
    } catch (cause) {
      throw new Error('Cannot stage the temporary SSH private key', { cause });
    }
  }

  return async (request, { signal }, use) => {
    const steps: CleanupStep[] = [];
    let operation: CredentialResult<Awaited<ReturnType<typeof use>>>['operation'];
    let started = false;
    try {
      const binding = await prepare(request, signal, steps);
      signal.throwIfAborted();
      started = true;
      // TypeScript cannot narrow the generic callback along with request.type.
      const value = await use(binding as Parameters<typeof use>[0]);
      operation = { status: 'returned', value };
    } catch (error) {
      operation = started
        ? { status: 'threw', error }
        : { status: 'notStarted', error: signal.aborted ? signal.reason : error };
    }
    return { operation, cleanup: await cleanup(steps, wake) };
  };
}
