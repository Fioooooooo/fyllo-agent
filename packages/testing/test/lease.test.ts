// The engine lease in createFyllo (design 02, "the lease"): one active engine per store,
// standby engines wait, and an engine that lost the lease stops and can't write.
import {
  allowlistGate,
  createFyllo,
  type DomainEvent,
  type Fyllo,
  LeaseLostError,
} from '@fyllo-agent/core';
import { afterEach, describe, expect, test } from 'vitest';
import { type MemoryStore, memoryStore } from '../src/memory-store.js';
import { now, playbook, recordingSource, stubRuntime } from './helpers/framework-fixtures.js';

const TTL = 60;
const running: Fyllo[] = [];
afterEach(async () => {
  for (const f of running.splice(0)) await f.stop();
});

/** An engine on its own handle of `store`, with its own clock for lease expiry. */
function engine(store: MemoryStore, owner: string, clock?: () => Date) {
  const src = recordingSource();
  const events: DomainEvent[] = [];
  const fyllo = createFyllo({
    store: store.connect(clock ? { clock } : {}),
    runtime: stubRuntime().runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
    playbooks: [playbook],
    observers: [{ on: (e) => void events.push(e) }],
    lease: { owner, ttlMs: TTL },
  });
  running.push(fyllo);
  return { fyllo, src, events };
}

describe('engine lease', () => {
  test('a second engine waits as standby until the first one stops', async () => {
    const store = memoryStore();
    const a = engine(store, 'A');
    const b = engine(store, 'B');
    await a.fyllo.start();

    let bStarted = false;
    const starting = b.fyllo.start().then(() => {
      bStarted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, TTL * 2)); // A renews; B keeps waiting
    expect(bStarted).toBe(false);

    await a.fyllo.stop(); // releases the lease
    await starting;
    expect(bStarted).toBe(true);
    expect(await b.src.say('!echo from B')).toBe('accepted');
  });

  test('an engine that stalled loses the lease: it stops, cannot write, and says so', async () => {
    const store = memoryStore();
    // A's clock is stuck, as in a long pause: its renewals don't extend the lease in B's time.
    const a = engine(store, 'A', () => now);
    const b = engine(store, 'B', () => new Date(now.getTime() + TTL + 1));
    await a.fyllo.start();
    await a.fyllo.settle();

    await b.fyllo.start(); // takes over the expired lease
    await a.fyllo.lost;
    expect(a.events).toContainEqual({
      type: 'health',
      component: 'engine',
      status: 'error',
      detail: "lease 'engine' was taken over; this engine stopped",
    });
    // Fencing: anything A still tries to commit fails.
    await expect(a.src.say('!echo too late')).rejects.toBeInstanceOf(LeaseLostError);
    expect(store.snapshot().triggers).toEqual([]);

    expect(await b.src.say('!echo from B')).toBe('accepted');
    expect(store.snapshot().triggers.map((t) => t.text)).toEqual(['!echo from B']);
  });

  test('stop() while waiting for the lease makes start() reject', async () => {
    const store = memoryStore();
    const a = engine(store, 'A');
    const b = engine(store, 'B');
    await a.fyllo.start();
    const starting = b.fyllo.start();
    await b.fyllo.stop();
    await expect(starting).rejects.toThrow('stopped while waiting for the engine lease');
  });
});
