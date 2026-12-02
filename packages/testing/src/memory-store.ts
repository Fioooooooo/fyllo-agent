import type {
  Decision,
  Effect,
  Repo,
  Store,
  StoredEffect,
  Thread,
  Ticket,
  Trigger,
  Tx,
} from '@fyllo-agent/core';

interface Data {
  triggers: Map<string, Trigger>;
  threads: Map<string, Thread>;
  tickets: Map<string, Ticket>;
  decisions: Map<string, Decision>;
  effects: Map<string, StoredEffect>;
  seq: number;
}

/** Everything in a memory store, for assertions. Documents are copies. */
export interface MemorySnapshot {
  triggers: Trigger[];
  threads: Thread[];
  tickets: Ticket[];
  decisions: Decision[];
  /** In queue order. Includes parked rows. */
  effects: StoredEffect[];
}

export interface MemoryStore extends Store {
  snapshot(): MemorySnapshot;
}

/**
 * A `Store` in memory, for tests and local experiments. Transactions run one at a time and
 * roll back when the function throws. Documents are copied on read and write, so callers can
 * never change stored state by accident.
 */
export function memoryStore(): MemoryStore {
  let data: Data = {
    triggers: new Map(),
    threads: new Map(),
    tickets: new Map(),
    decisions: new Map(),
    effects: new Map(),
    seq: 0,
  };
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  async function run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (closed) throw new Error('store is closed');
    const working: Data = {
      triggers: new Map(data.triggers),
      threads: new Map(data.threads),
      tickets: new Map(data.tickets),
      decisions: new Map(data.decisions),
      effects: new Map(data.effects),
      seq: data.seq,
    };
    const result = await fn(txOver(working));
    data = working; // commit
    return result;
  }

  return {
    transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      const result = tail.then(() => run(fn));
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async close() {
      closed = true;
    },
    snapshot() {
      return structuredClone({
        triggers: [...data.triggers.values()],
        threads: [...data.threads.values()],
        tickets: [...data.tickets.values()],
        decisions: [...data.decisions.values()],
        effects: [...data.effects.values()].sort((a, b) => a.seq - b.seq),
      });
    },
  };
}

function repo<T extends { id: string }>(map: Map<string, T>): Repo<T['id'], T> {
  return {
    async get(id) {
      const doc = map.get(id);
      return doc && structuredClone(doc);
    },
    async put(doc) {
      map.set(doc.id, structuredClone(doc));
    },
  };
}

function txOver(d: Data): Tx {
  const rowId = (e: Pick<Effect, 'kind' | 'key'>) => `${e.kind}\u0000${e.key}`;
  return {
    triggers: repo(d.triggers),
    threads: repo(d.threads),
    tickets: repo(d.tickets),
    decisions: repo(d.decisions),
    effects: {
      async enqueue(effects, now) {
        for (const effect of effects) {
          const existing = d.effects.get(rowId(effect));
          if (existing) {
            const row = {
              ...structuredClone(effect),
              seq: existing.seq,
              generation: existing.generation + 1,
              attempts: existing.attempts,
              dueAt: now,
            } as StoredEffect;
            d.effects.set(rowId(effect), row);
          } else {
            d.seq += 1;
            const row = {
              ...structuredClone(effect),
              seq: d.seq,
              generation: 0,
              attempts: 0,
              dueAt: now,
            } as StoredEffect;
            d.effects.set(rowId(effect), row);
          }
        }
      },
      async due(now, limit) {
        const rows = [...d.effects.values()].sort((a, b) => a.seq - b.seq);
        const blocked = new Set<string>();
        const due: StoredEffect[] = [];
        for (const row of rows) {
          if (row.orderKey !== undefined) {
            if (blocked.has(row.orderKey)) continue;
            blocked.add(row.orderKey);
          }
          if (row.dueAt !== null && row.dueAt <= now) due.push(structuredClone(row));
          if (due.length >= limit) break;
        }
        return due;
      },
      async complete(effect) {
        const row = d.effects.get(rowId(effect));
        if (row && row.generation === effect.generation) d.effects.delete(rowId(effect));
      },
      async fail(effect, error, retryAt) {
        const row = d.effects.get(rowId(effect));
        if (!row || row.generation !== effect.generation) return;
        d.effects.set(rowId(effect), {
          ...row,
          attempts: row.attempts + 1,
          lastError: error,
          dueAt: retryAt,
        });
      },
    },
  };
}
