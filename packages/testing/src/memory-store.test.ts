import type { Effect } from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { memoryStore } from './memory-store.js';

const now = new Date('2026-12-01T09:00:00Z');
const send = (key: string, orderKey?: string): Effect => ({
  kind: 'send_message',
  key,
  ...(orderKey ? { orderKey } : {}),
  payload: { message: { id: key, to: { source: 'cli', target: 'main' }, text: key } },
});

describe('memoryStore', () => {
  test('a failed transaction leaves nothing behind', async () => {
    const store = memoryStore();
    await expect(
      store.transaction(async (tx) => {
        await tx.effects.enqueue([send('a')], now);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(store.snapshot().effects).toEqual([]);
  });

  test('documents are copies', async () => {
    const store = memoryStore();
    const decision = {
      id: 'd1',
      kind: 'ignore' as const,
      triggers: [],
      by: 'engine' as const,
      reason: 'x',
      at: now,
    };
    await store.transaction((tx) => tx.decisions.put(decision));
    decision.reason = 'changed';
    const read = await store.transaction((tx) => tx.decisions.get('d1'));
    expect(read?.reason).toBe('x');
  });

  test('effects come out in order; an orderKey runs head-of-line', async () => {
    const store = memoryStore();
    await store.transaction((tx) =>
      tx.effects.enqueue([send('a', 'k'), send('b', 'k'), send('c')], now),
    );
    const due = await store.transaction((tx) => tx.effects.due(now, 10));
    expect(due.map((e) => e.key)).toEqual(['a', 'c']);
    await store.transaction((tx) => tx.effects.complete(due[0] as never));
    const next = await store.transaction((tx) => tx.effects.due(now, 10));
    expect(next.map((e) => e.key)).toEqual(['b', 'c']);
  });

  test('re-enqueueing coalesces; completing an older generation keeps the row', async () => {
    const store = memoryStore();
    await store.transaction((tx) => tx.effects.enqueue([send('a')], now));
    const [first] = await store.transaction((tx) => tx.effects.due(now, 10));
    await store.transaction((tx) => tx.effects.enqueue([send('a')], now));
    await store.transaction((tx) => tx.effects.complete(first as never));
    expect(store.snapshot().effects).toMatchObject([{ key: 'a', generation: 1 }]);
  });

  test('a parked row is not due and blocks its orderKey', async () => {
    const store = memoryStore();
    await store.transaction((tx) => tx.effects.enqueue([send('a', 'k'), send('b', 'k')], now));
    const [a] = await store.transaction((tx) => tx.effects.due(now, 10));
    await store.transaction((tx) => tx.effects.fail(a as never, 'down', null));
    expect(await store.transaction((tx) => tx.effects.due(now, 10))).toEqual([]);
    expect(store.snapshot().effects[0]).toMatchObject({
      attempts: 1,
      lastError: 'down',
      dueAt: null,
    });
  });
});
