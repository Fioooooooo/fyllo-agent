import { AsyncLocalStorage } from 'node:async_hooks';
import type { CredentialResult } from '@fyllo-agent/core/spi';

// A new SDK handle can refer to the same sandbox. The lock covers cleanup, not ordinary exec.
const waiting = new Map<string, Set<() => void>>();
const active = new AsyncLocalStorage<Set<string>>();

function waitForTurn(queue: Set<() => void>, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const start = () => {
      queue.delete(start);
      signal.removeEventListener('abort', cancel);
      resolve(true);
    };
    const cancel = () => {
      queue.delete(start);
      resolve(false);
    };
    queue.add(start);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function inTurn<T>(
  id: string,
  signal: AbortSignal,
  run: () => Promise<CredentialResult<T>>,
): Promise<CredentialResult<T>> {
  const skipped = (error: unknown): CredentialResult<T> => ({
    operation: { status: 'notStarted', error },
    cleanup: { status: 'completed' },
  });
  if (signal.aborted) return skipped(signal.reason);
  const parents = active.getStore();
  if (parents?.has(id)) return skipped(new Error('Nested credential request on the same sandbox'));

  const queue = waiting.get(id);
  if (!queue) waiting.set(id, new Set());
  else if (!(await waitForTurn(queue, signal))) return skipped(signal.reason);

  try {
    if (signal.aborted) return skipped(signal.reason);
    return await active.run(new Set(parents).add(id), run);
  } finally {
    const next = waiting.get(id)?.values().next().value;
    if (next) next();
    else waiting.delete(id);
  }
}
