import {
  type Decision,
  type Effect,
  LeaseLostError,
  type Store,
  type StoredEffect,
  type Ticket,
  type Tx,
} from '@fyllo-agent/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

/** One empty database for one test. */
export interface StoreUnderTest {
  /**
   * A new handle on the database, as a separate process would open it. `clock` is the
   * handle's clock for lease expiry (default: the system clock).
   */
  open(options?: { clock?: () => Date }): Promise<Store>;
  /** Called after the test, after every opened handle is closed. */
  cleanup?(): Promise<void>;
}

/**
 * The contract every `Store` must pass (design 02, "Store"; 04, "Durability"). Call it in a
 * test file of the store package:
 *
 *   storeContract('sqliteStore', async () => { … return { open, cleanup } });
 */
export function storeContract(name: string, create: () => Promise<StoreUnderTest>): void {
  describe(`${name}: Store contract`, () => {
    let db: StoreUnderTest;
    let handles: Store[];
    const open = async (options?: { clock?: () => Date }) => {
      const store = await db.open(options);
      handles.push(store);
      return store;
    };

    beforeEach(async () => {
      db = await create();
      handles = [];
    });
    afterEach(async () => {
      for (const store of handles) await store.close();
      await db.cleanup?.();
    });

    describe('documents', () => {
      test('round-trip with Dates; get of a missing id is undefined', async () => {
        const store = await open();
        const t = ticket('k1', 'open', T0);
        await store.transaction((tx) => tx.tickets.put(t));
        const back = await store.transaction((tx) => tx.tickets.get('k1'));
        expect(back).toEqual(t);
        expect(back?.createdAt).toBeInstanceOf(Date);
        expect(await store.transaction((tx) => tx.tickets.get('nope'))).toBeUndefined();
      });

      test('put replaces the whole document', async () => {
        const store = await open();
        await store.transaction((tx) => tx.decisions.put(decision('d1', { playbook: 'echo' })));
        await store.transaction((tx) => tx.decisions.put(decision('d1')));
        const back = await store.transaction((tx) => tx.decisions.get('d1'));
        expect(back).toEqual(decision('d1'));
      });

      test('documents are copies', async () => {
        const store = await open();
        const d = decision('d1');
        await store.transaction((tx) => tx.decisions.put(d));
        d.reason = 'changed';
        const read = await store.transaction((tx) => tx.decisions.get('d1'));
        expect(read?.reason).toBe('x');
      });

      test('a failed transaction leaves nothing behind', async () => {
        const store = await open();
        await expect(
          store.transaction(async (tx) => {
            await tx.decisions.put(decision('d1'));
            await tx.effects.enqueue([send('a')], T0);
            throw new Error('boom');
          }),
        ).rejects.toThrow('boom');
        expect(await store.transaction((tx) => tx.decisions.get('d1'))).toBeUndefined();
        expect(await store.transaction((tx) => tx.effects.due(T0, 10))).toEqual([]);
      });

      test('a document that is not JSON plus Dates is refused and rolls back', async () => {
        const store = await open();
        const bad = { ...decision('d2'), extra: new Map() } as unknown as Decision;
        await expect(
          store.transaction(async (tx) => {
            await tx.decisions.put(decision('d1'));
            await tx.decisions.put(bad);
          }),
        ).rejects.toThrow('Not a storable document');
        expect(await store.transaction((tx) => tx.decisions.get('d1'))).toBeUndefined();
      });

      test('listOpen returns open tickets, oldest first', async () => {
        const store = await open();
        await store.transaction(async (tx) => {
          await tx.tickets.put(ticket('k3', 'open', at(3)));
          await tx.tickets.put(ticket('k1', 'open', at(1)));
          await tx.tickets.put(ticket('k2', 'ended', at(2)));
        });
        const ids = async () =>
          (await store.transaction((tx) => tx.tickets.listOpen())).map((t) => t.id);
        expect(await ids()).toEqual(['k1', 'k3']);
        // Ending a ticket takes it out of the working set.
        await store.transaction((tx) => tx.tickets.put(ticket('k1', 'ended', at(1))));
        expect(await ids()).toEqual(['k3']);
      });

      test('every repo stores its documents: triggers, threads, decisions, dispositions', async () => {
        const store = await open();
        const trigger = {
          id: 'cli:1' as const,
          source: 'cli',
          kind: 'message',
          threads: ['cli:main' as const],
          actor: { id: 'me', kind: 'human' as const },
          addressed: 'direct' as const,
          text: 'hi',
          at: T0,
          receivedAt: T0,
          replyTo: [{ source: 'cli', target: 'main' }],
          data: { labels: ['bug'] },
        };
        const thread = {
          id: 'cli:main' as const,
          triggers: ['cli:1' as const],
          subscriptions: [],
          batch: [],
        };
        const disposition = {
          id: 'cli:1' as const,
          at: T0,
          deliveredTo: [],
          admission: { strength: 'none' as const, reason: 'not allowed' },
          decision: { kind: 'ignore' as const, reason: 'gate: not allowed' },
        };
        await store.transaction(async (tx) => {
          await tx.triggers.put(trigger);
          await tx.threads.put(thread);
          await tx.decisions.put(decision('d1'));
          await tx.dispositions.put(disposition);
        });
        await store.transaction(async (tx) => {
          expect(await tx.triggers.get('cli:1')).toEqual(trigger);
          expect(await tx.threads.get('cli:main')).toEqual(thread);
          expect(await tx.decisions.get('d1')).toEqual(decision('d1'));
          expect(await tx.dispositions.get('cli:1')).toEqual(disposition);
        });
      });

      test('tool call records: stored by id, replaced whole by put, rolled back with the transaction', async () => {
        const store = await open();
        const started = {
          id: 't1/1',
          ticket: 't1',
          n: 1,
          tool: 'logs_query',
          args: { q: 'error', since: '2026-12-01', nested: [1, { deep: true }] },
        };
        const ended = {
          ...started,
          issues: [{ message: 'too wide', path: 'since' }],
          text: `${'x'.repeat(100_000)}é漢字`,
          data: { rows: 3, at: T0 },
        };
        await store.transaction((tx) => tx.toolCalls.put(started));
        expect(await store.transaction((tx) => tx.toolCalls.get('t1/1'))).toEqual(started);
        await store.transaction((tx) => tx.toolCalls.put(ended));
        await store.transaction((tx) => tx.toolCalls.put({ ...started, id: 't1/2', n: 2 }));
        await store.transaction(async (tx) => {
          expect(await tx.toolCalls.get('t1/1')).toEqual(ended);
          expect(await tx.toolCalls.get('t1/2')).toMatchObject({ n: 2 });
          expect(await tx.toolCalls.get('t2/1')).toBeUndefined();
        });
        await expect(
          store.transaction(async (tx) => {
            await tx.toolCalls.put({ ...started, id: 't1/3', n: 3 });
            throw new Error('abort');
          }),
        ).rejects.toThrow('abort');
        expect(await store.transaction((tx) => tx.toolCalls.get('t1/3'))).toBeUndefined();
      });

      test('another handle sees committed data', async () => {
        const a = await open();
        const b = await open();
        await a.transaction((tx) => tx.decisions.put(decision('d1')));
        expect(await b.transaction((tx) => tx.decisions.get('d1'))).toEqual(decision('d1'));
      });
    });

    describe('decision list', () => {
      const ids = async (store: Store, query?: Parameters<Tx['decisions']['list']>[0]) =>
        (await store.transaction((tx) => tx.decisions.list(query))).map((d) => d.id);

      test('newest first, ties by id descending; documents round-trip', async () => {
        const store = await open();
        const d3 = decision('d3', { kind: 'would_accept', playbook: 'bugfix', at: at(3) });
        await store.transaction(async (tx) => {
          await tx.decisions.put(decision('d1', { at: at(1) }));
          await tx.decisions.put(d3);
          await tx.decisions.put(decision('d2a', { at: at(2) }));
          await tx.decisions.put(decision('d2b', { at: at(2) }));
        });
        expect(await ids(store)).toEqual(['d3', 'd2b', 'd2a', 'd1']);
        const [first] = await store.transaction((tx) => tx.decisions.list({ limit: 1 }));
        expect(first).toEqual(d3);
        expect(first?.at).toBeInstanceOf(Date);
      });

      test('filters by kinds, playbook, since and before; limit', async () => {
        const store = await open();
        await store.transaction(async (tx) => {
          await tx.decisions.put(
            decision('a', { kind: 'would_accept', playbook: 'bugfix', at: at(1) }),
          );
          await tx.decisions.put(decision('b', { kind: 'ignore', at: at(2) }));
          await tx.decisions.put(decision('c', { kind: 'accept', playbook: 'bugfix', at: at(3) }));
          await tx.decisions.put(
            decision('d', { kind: 'would_accept', playbook: 'other', at: at(4) }),
          );
        });
        expect(await ids(store, { kinds: ['would_accept'] })).toEqual(['d', 'a']);
        expect(await ids(store, { kinds: ['would_accept', 'accept'] })).toEqual(['d', 'c', 'a']);
        expect(await ids(store, { playbook: 'bugfix' })).toEqual(['c', 'a']);
        expect(await ids(store, { since: at(2) })).toEqual(['d', 'c', 'b']);
        expect(await ids(store, { before: at(3) })).toEqual(['b', 'a']);
        expect(await ids(store, { since: at(2), before: at(4) })).toEqual(['c', 'b']);
        expect(await ids(store, { limit: 2 })).toEqual(['d', 'c']);
        expect(await ids(store, { kinds: [] })).toEqual([]);
      });

      test('a rewritten decision is listed by its new fields', async () => {
        const store = await open();
        await store.transaction((tx) => tx.decisions.put(decision('a', { at: at(1) })));
        await store.transaction((tx) =>
          tx.decisions.put(decision('a', { kind: 'would_accept', playbook: 'p', at: at(5) })),
        );
        expect(await ids(store, { kinds: ['ignore'] })).toEqual([]);
        expect(await ids(store, { playbook: 'p', since: at(5) })).toEqual(['a']);
      });
    });

    describe('key-value', () => {
      test('set, get and delete; values round-trip with Dates', async () => {
        const store = await open();
        const value = { cursor: T0, seen: ['x'], n: 1 };
        await store.transaction((tx) => tx.kv.set('source:gh:cursor', value));
        const back = await store.transaction((tx) => tx.kv.get('source:gh:cursor'));
        expect(back).toEqual(value);
        expect((back as typeof value).cursor).toBeInstanceOf(Date);
        await store.transaction((tx) => tx.kv.set('source:gh:cursor', 'replaced'));
        expect(await store.transaction((tx) => tx.kv.get('source:gh:cursor'))).toBe('replaced');
        await store.transaction((tx) => tx.kv.delete('source:gh:cursor'));
        expect(await store.transaction((tx) => tx.kv.get('source:gh:cursor'))).toBeUndefined();
        await store.transaction((tx) => tx.kv.delete('missing'));
      });

      test('a failed transaction leaves no value behind; non-documents are refused', async () => {
        const store = await open();
        await expect(
          store.transaction(async (tx) => {
            await tx.kv.set('k', 1);
            throw new Error('boom');
          }),
        ).rejects.toThrow('boom');
        expect(await store.transaction((tx) => tx.kv.get('k'))).toBeUndefined();
        await expect(store.transaction((tx) => tx.kv.set('k', { f: () => 1 }))).rejects.toThrow();
        expect(await store.transaction((tx) => tx.kv.get('k'))).toBeUndefined();
      });

      test('another handle sees committed values', async () => {
        const a = await open();
        const b = await open();
        await a.transaction((tx) => tx.kv.set('k', { v: 1 }));
        expect(await b.transaction((tx) => tx.kv.get('k'))).toEqual({ v: 1 });
      });
    });

    describe('effect queue', () => {
      const due = (store: Store, now = T0, limit = 10) =>
        store.transaction((tx) => tx.effects.due(now, limit));
      const keys = (rows: StoredEffect[]) => rows.map((e) => e.key);

      test('a new row is due at enqueue time with its payload intact', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a', 'k')], at(5)));
        expect(await due(store, at(4))).toEqual([]);
        const [row] = await due(store, at(5));
        expect(row).toMatchObject({
          ...send('a', 'k'),
          generation: 0,
          attempts: 0,
          dueAt: at(5),
        });
        expect(row?.dueAt).toBeInstanceOf(Date);
      });

      test('notBefore delays a row; it is stored as dueAt', async () => {
        const store = await open();
        await store.transaction((tx) =>
          tx.effects.enqueue([{ ...send('a'), notBefore: at(30) }, send('b')], T0),
        );
        expect(keys(await due(store))).toEqual(['b']);
        const [row] = await due(store, at(30));
        expect(row).toMatchObject({ key: 'a', dueAt: at(30) });
        expect(row).not.toHaveProperty('notBefore');
      });

      test('rows come out in seq order; limit applies', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a'), send('b')], T0));
        await store.transaction((tx) => tx.effects.enqueue([send('c')], T0));
        expect(keys(await due(store))).toEqual(['a', 'b', 'c']);
        expect(keys(await due(store, T0, 2))).toEqual(['a', 'b']);
      });

      test('an orderKey runs head-of-line', async () => {
        const store = await open();
        await store.transaction((tx) =>
          tx.effects.enqueue([send('a', 'k'), send('b', 'k'), send('c')], T0),
        );
        const first = await due(store);
        expect(keys(first)).toEqual(['a', 'c']);
        await store.transaction((tx) => tx.effects.complete(first[0] as StoredEffect));
        expect(keys(await due(store))).toEqual(['b', 'c']);
      });

      test('a head waiting for a retry holds back its orderKey', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a', 'k'), send('b', 'k')], T0));
        const [a] = await due(store);
        await store.transaction((tx) => tx.effects.fail(a as StoredEffect, 'down', at(60)));
        expect(await due(store, at(59))).toEqual([]);
        expect(keys(await due(store, at(60)))).toEqual(['a']);
      });

      test('fail counts attempts; postpone does not', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a')], T0));
        let [row] = await due(store);
        await store.transaction((tx) => tx.effects.fail(row as StoredEffect, 'e1', at(1)));
        [row] = await due(store, at(1));
        expect(row).toMatchObject({ attempts: 1, lastError: 'e1', dueAt: at(1) });
        await store.transaction((tx) => tx.effects.postpone(row as StoredEffect, at(30)));
        expect(await due(store, at(29))).toEqual([]);
        [row] = await due(store, at(30));
        expect(row).toMatchObject({ attempts: 1, lastError: 'e1', dueAt: at(30) });
      });

      test('a parked row is not due, does not hold its orderKey, and is listed as parked', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a', 'k'), send('b', 'k')], T0));
        const [a] = await due(store);
        await store.transaction((tx) => tx.effects.fail(a as StoredEffect, 'gone', null));
        expect(keys(await due(store, at(1000)))).toEqual(['b']);
        expect(await store.transaction((tx) => tx.effects.parked(10))).toMatchObject([
          { key: 'a', attempts: 1, lastError: 'gone', dueAt: null },
        ]);
      });

      test('nextDueAt is the earliest due time of rows that are not parked', async () => {
        const store = await open();
        const next = () => store.transaction((tx) => tx.effects.nextDueAt());
        expect(await next()).toBeNull();
        await store.transaction((tx) => tx.effects.enqueue([send('a'), send('b')], at(10)));
        const [a, b] = await due(store, at(10));
        await store.transaction(async (tx) => {
          await tx.effects.fail(a as StoredEffect, 'x', null);
          await tx.effects.postpone(b as StoredEffect, at(40));
        });
        expect(await next()).toEqual(at(40));
      });

      test('re-enqueueing coalesces: same seq, new generation, attempts reset, unparked', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a'), send('b')], T0));
        const [first] = await due(store);
        await store.transaction((tx) => tx.effects.fail(first as StoredEffect, 'x', null));
        const updated: Effect = { ...send('a'), orderKey: 'k2' };
        await store.transaction((tx) => tx.effects.enqueue([updated], at(5)));
        const rows = await due(store, at(5));
        expect(keys(rows)).toEqual(['a', 'b']);
        expect(rows[0]).toMatchObject({ generation: 1, attempts: 0, orderKey: 'k2', dueAt: at(5) });
        expect(rows[0]?.lastError).toBeUndefined();
      });

      test('complete, fail and postpone of an older generation keep the newer row', async () => {
        const store = await open();
        await store.transaction((tx) => tx.effects.enqueue([send('a')], T0));
        const [old] = await due(store);
        await store.transaction((tx) => tx.effects.enqueue([send('a')], T0));
        await store.transaction(async (tx) => {
          await tx.effects.fail(old as StoredEffect, 'stale', null);
          await tx.effects.postpone(old as StoredEffect, at(99));
          await tx.effects.complete(old as StoredEffect);
        });
        expect(await due(store)).toMatchObject([{ key: 'a', generation: 1, attempts: 0 }]);
      });

      test('complete deletes the row; the same kind with another key is a separate row', async () => {
        const store = await open();
        const other: Effect = {
          kind: 'close_session',
          key: 'a',
          payload: { ticket: 't', session: 's' },
        };
        await store.transaction((tx) => tx.effects.enqueue([send('a'), other], T0));
        const [row] = await due(store);
        await store.transaction((tx) => tx.effects.complete(row as StoredEffect));
        expect(await due(store)).toMatchObject([{ kind: 'close_session', key: 'a' }]);
      });
    });

    describe('lease', () => {
      const TTL = 60;

      test('the first owner gets it; a second owner waits until it is released', async () => {
        const a = await open();
        const b = await open();
        const lease = await a.acquireLease('engine', { owner: 'A', ttlMs: TTL });
        expect(lease).toMatchObject({ name: 'engine', owner: 'A' });

        const abort = new AbortController();
        const waiting = b.acquireLease('engine', { owner: 'B', ttlMs: TTL, signal: abort.signal });
        let gotIt = false;
        void waiting.then(() => {
          gotIt = true;
        });
        await sleep(TTL * 2); // A keeps renewing, so B keeps waiting
        expect(gotIt).toBe(false);

        await lease.dispose();
        const second = await waiting;
        expect(second.owner).toBe('B');
        await second.dispose();
      });

      test('waiting can be aborted', async () => {
        const a = await open();
        const b = await open();
        await a.acquireLease('engine', { owner: 'A', ttlMs: TTL });
        const abort = new AbortController();
        const waiting = b.acquireLease('engine', { owner: 'B', ttlMs: TTL, signal: abort.signal });
        abort.abort(new Error('shutting down'));
        await expect(waiting).rejects.toThrow('shutting down');
      });

      test('after expiry another owner takes over; the old owner is fenced and told', async () => {
        // A's clock is stuck: it renews into the past, like an engine that stalled.
        const a = await open({ clock: () => T0 });
        const b = await open({ clock: () => at(TTL + 1) });
        const leaseA = await a.acquireLease('engine', { owner: 'A', ttlMs: TTL });
        await a.transaction((tx) => tx.decisions.put(decision('d1')));

        const leaseB = await b.acquireLease('engine', { owner: 'B', ttlMs: TTL });
        expect(leaseB.owner).toBe('B');

        await expect(a.transaction((tx) => tx.decisions.put(decision('d2')))).rejects.toThrow(
          LeaseLostError,
        );
        await leaseA.lost; // resolves
        expect(await b.transaction((tx) => tx.decisions.get('d2'))).toBeUndefined();
        await b.transaction((tx) => tx.decisions.put(decision('d3')));
        await leaseB.dispose();
      });

      test('a renewal that finds another owner marks the lease lost', async () => {
        const a = await open({ clock: () => T0 });
        const b = await open({ clock: () => at(TTL + 1) });
        const leaseA = await a.acquireLease('engine', { owner: 'A', ttlMs: TTL });
        const leaseB = await b.acquireLease('engine', { owner: 'B', ttlMs: TTL });
        await leaseA.lost; // no transaction needed: A's next renewal finds B
        await leaseB.dispose();
      });

      test('a handle without a lease is not fenced; releasing a lease unfences it', async () => {
        const a = await open();
        const lease = await a.acquireLease('engine', { owner: 'A', ttlMs: TTL });
        await lease.dispose();
        const b = await open();
        await b.transaction((tx) => tx.decisions.put(decision('d1')));
        await a.transaction((tx) => tx.decisions.put(decision('d2')));
      });
    });
  });
}

const T0 = new Date('2026-12-01T09:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function send(key: string, orderKey?: string): Effect {
  return {
    kind: 'send_message',
    key,
    ...(orderKey ? { orderKey } : {}),
    payload: { message: { id: key, to: { source: 'cli', target: 'main' }, text: key } },
  };
}

function decision(id: string, extra: Partial<Decision> = {}): Decision {
  return { id, kind: 'ignore', triggers: [], by: 'engine', reason: 'x', at: T0, ...extra };
}

function ticket(id: string, status: Ticket['status'], createdAt: Date): Ticket {
  return {
    id,
    title: id,
    shortName: `echo-${id}`,
    mandate: {
      playbook: 'echo',
      playbookVersion: 1,
      strength: 'explicit',
      actor: { id: 'me', kind: 'human' },
      source: 'cli',
      matchedBy: 'playbook',
      scope: id,
    },
    status,
    stage: 'received',
    origin: 'cli:1',
    data: { nested: { when: createdAt } },
    threads: [{ thread: 'cli:main', kind: 'owner' }],
    channels: [{ source: 'cli', target: 'main' }],
    assignments: [],
    inputs: [],
    reports: [],
    evidence: [],
    messages: [],
    effectFailures: [],
    toolCalls: [],
    createdAt,
  };
}
