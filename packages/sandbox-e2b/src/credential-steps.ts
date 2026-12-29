import type { CredentialResult } from '@fyllo-agent/core/spi';
import type { Sandbox as RemoteSandbox } from 'e2b';

export interface CleanupStep {
  action: string;
  needsSandbox: boolean;
  run(signal: AbortSignal): Promise<unknown>;
}

export type Wake = (extraMs: number, signal: AbortSignal) => Promise<RemoteSandbox>;
const stepMs = 10_000;

// Aborting a client request cannot recall a remote write. Check cancellation between
// setup calls, and give each write its own deadline so cleanup waits for its reply.
export function setupSignal(caller: AbortSignal) {
  caller.throwIfAborted();
  return AbortSignal.timeout(stepMs);
}

export async function cleanup(
  steps: CleanupStep[],
  wake?: Wake,
): Promise<CredentialResult<unknown>['cleanup']> {
  const failures: string[] = [];
  for (const step of steps.reverse()) {
    // A stuck restore must not consume the time for destroying the Secret.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), stepMs);
    const { signal } = controller;
    try {
      const deadline = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      if (step.needsSandbox && wake) await Promise.race([wake(stepMs, signal), deadline]);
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
