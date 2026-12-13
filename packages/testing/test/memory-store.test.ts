import { storeContract } from '@fyllo-agent/testing/contract';
import { expect, test } from 'vitest';
import { memoryStore } from '../src/memory-store.js';

storeContract('memoryStore', async () => {
  const root = memoryStore();
  return { open: async (options) => root.connect(options) };
});

test('snapshot shows committed documents and effects in queue order', async () => {
  const store = memoryStore();
  await store.transaction((tx) =>
    tx.effects.enqueue(
      [
        { kind: 'close_session', key: 'b', payload: { ticket: 't', session: 's' } },
        { kind: 'close_session', key: 'a', payload: { ticket: 't', session: 's' } },
      ],
      new Date(0),
    ),
  );
  expect(store.snapshot().effects.map((e) => e.key)).toEqual(['b', 'a']);
});
