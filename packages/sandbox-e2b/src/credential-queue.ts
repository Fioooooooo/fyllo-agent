import { AsyncLocalStorage } from 'node:async_hooks';
import type { CredentialResult } from '@fyllo-agent/core/spi';

// A new SDK handle can refer to the same sandbox. The lock covers cleanup, not ordinary exec.
const waiting = new Map<string, Set<() => void>>();
const active = new AsyncLocalStorage<{ id: string; done: boolean }[]>();

function waitForTurn(queue: Set<() => void>, signal?: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const start = () => {
      queue.delete(start);
      signal?.removeEventListener('abort', cancel);
      resolve(true);
    };
    const cancel = () => {
      queue.delete(start);
      resolve(false);
    };
    queue.add(start);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// Recovery and pause join the same queue so neither can race a credential operation.
export async function serialized<T>(
  id: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return;
  const queue = waiting.get(id);
  if (!queue) waiting.set(id, new Set());
  else if (!(await waitForTurn(queue, signal))) return;
  try {
    if (signal?.aborted) return;
    return await run();
  } finally {
    const next = waiting.get(id)?.values().next().value;
    if (next) next();
    else waiting.delete(id);
  }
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
  const parents = active.getStore()?.filter((turn) => !turn.done) ?? [];
  if (parents.some((turn) => turn.id === id))
    return skipped(new Error('Nested credential request on the same sandbox'));

  const result = await serialized(
    id,
    async () => {
      // Descendant async contexts can outlive this turn, including through another sandbox.
      const turn = { id, done: false };
      try {
        return await active.run([...parents, turn], run);
      } finally {
        turn.done = true;
      }
    },
    signal,
  );
  return result ?? skipped(signal.reason);
}
