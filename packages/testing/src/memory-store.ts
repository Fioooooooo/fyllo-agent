import {
  checkFence,
  type Decision,
  type DecisionRepo,
  type DispositionRecord,
  decisionLimit,
  decodeDocument,
  type Effect,
  encodeDocument,
  type HeldLease,
  holdLease,
  type KeyValue,
  type Repo,
  type Store,
  type StoredEffect,
  type Thread,
  type Ticket,
  type TicketRepo,
  type ToolCall,
  type Trigger,
  type Tx,
} from '@fyllo-agent/core';

/** Encoded documents by id. */
type Docs = Map<string, string>;

interface Data {
  triggers: Docs;
  threads: Docs;
  tickets: Docs;
  decisions: Docs;
  dispositions: Docs;
  toolCalls: Docs;
  /** Encoded values by key. */
  kv: Docs;
  /** Encoded `StoredEffect`s by `kind\0key`. */
  effects: Docs;
  seq: number;
}

/** What all handles on one in-memory database share. */
interface Database {
  data: Data;
  leases: Map<string, { owner: string; expiresAt: Date }>;
  /** Transactions and lease operations run one at a time, across handles. */
  tail: Promise<unknown>;
}

/** Everything in a memory store, for assertions. Documents are copies. */
export interface MemorySnapshot {
  triggers: Trigger[];
  threads: Thread[];
  tickets: Ticket[];
  decisions: Decision[];
  dispositions: DispositionRecord[];
  /** Full tool call records, by id. */
  toolCalls: ToolCall[];
  /** In queue order. Includes parked rows. */
  effects: StoredEffect[];
}

export interface MemoryStore extends Store {
  snapshot(): MemorySnapshot;
  /**
   * Another handle on the same data, as a second process opening the same database would
   * get. Handles hold leases and are fenced independently. `clock` defaults to this handle's.
   */
  connect(options?: MemoryStoreOptions): MemoryStore;
  /**
   * Simulates the process that uses this handle dying: every later call on it fails, and its
   * leases are neither renewed nor released, so they expire. Other handles keep working.
   */
  kill(): void;
}

export interface MemoryStoreOptions {
  /** Clock for lease expiry. Default: the system clock. */
  clock?: () => Date;
}

/**
 * A `Store` in memory, for tests and local experiments. Transactions run one at a time and
 * roll back when the function throws. Documents go through the same codec as every other
 * store (JSON plus Dates), so data that a durable store would refuse is refused here too.
 */
export function memoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const db: Database = {
    data: {
      triggers: new Map(),
      threads: new Map(),
      tickets: new Map(),
      decisions: new Map(),
      dispositions: new Map(),
      toolCalls: new Map(),
      kv: new Map(),
      effects: new Map(),
      seq: 0,
    },
    leases: new Map(),
    tail: Promise.resolve(),
  };
  return handle(db, options.clock ?? (() => new Date()));
}

function handle(db: Database, clock: () => Date): MemoryStore {
  const leases = new Set<HeldLease>();
  let closed = false;
  let killed = false;

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    if (killed) return Promise.reject(new Error('store handle killed (simulated crash)'));
    const result = db.tail.then(() => {
      if (killed) throw new Error('store handle killed (simulated crash)');
      return fn();
    });
    db.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return {
    transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      return serial(async () => {
        if (closed) throw new Error('store is closed');
        await checkFence(leases, async (name) => db.leases.get(name)?.owner);
        const d = db.data;
        const working: Data = {
          triggers: new Map(d.triggers),
          threads: new Map(d.threads),
          tickets: new Map(d.tickets),
          decisions: new Map(d.decisions),
          dispositions: new Map(d.dispositions),
          toolCalls: new Map(d.toolCalls),
          kv: new Map(d.kv),
          effects: new Map(d.effects),
          seq: d.seq,
        };
        const result = await fn(txOver(working));
        db.data = working; // commit
        return result;
      });
    },

    async acquireLease(name, leaseOptions) {
      if (closed) throw new Error('store is closed');
      const lease = await holdLease(
        name,
        leaseOptions,
        {
          claim: (n, owner, expiresAt, now) =>
            serial(async () => {
              const current = db.leases.get(n);
              if (current && current.owner !== owner && current.expiresAt > now) return false;
              db.leases.set(n, { owner, expiresAt });
              return true;
            }),
          release: (n, owner) =>
            serial(async () => {
              if (db.leases.get(n)?.owner === owner) db.leases.delete(n);
            }),
        },
        clock,
      );
      leases.add(lease);
      return lease;
    },

    async close() {
      closed = true;
      for (const lease of leases) await lease.dispose();
    },

    snapshot() {
      const d = db.data;
      const all = <T>(docs: Docs) => [...docs.values()].map((s) => decodeDocument<T>(s));
      return {
        triggers: all<Trigger>(d.triggers),
        threads: all<Thread>(d.threads),
        tickets: all<Ticket>(d.tickets),
        decisions: all<Decision>(d.decisions),
        dispositions: all<DispositionRecord>(d.dispositions),
        toolCalls: all<ToolCall>(d.toolCalls),
        effects: all<StoredEffect>(d.effects).sort((a, b) => a.seq - b.seq),
      };
    },

    connect: (o) => handle(db, o?.clock ?? clock),

    kill() {
      killed = true;
    },
  };
}

function repo<T extends { id: string }>(docs: Docs): Repo<T['id'], T> {
  return {
    async get(id) {
      const doc = docs.get(id);
      return doc === undefined ? undefined : decodeDocument<T>(doc);
    },
    async put(doc) {
      docs.set(doc.id, encodeDocument(doc));
    },
  };
}

function decisionRepo(docs: Docs): DecisionRepo {
  return {
    ...repo<Decision>(docs),
    async list(query = {}) {
      const { kinds, playbook, since, before } = query;
      return [...docs.values()]
        .map((s) => decodeDocument<Decision>(s))
        .filter(
          (d) =>
            (!kinds || kinds.includes(d.kind)) &&
            (playbook === undefined || d.playbook === playbook) &&
            (!since || d.at >= since) &&
            (!before || d.at < before),
        )
        .sort((a, b) => b.at.getTime() - a.at.getTime() || cmp(b.id, a.id))
        .slice(0, decisionLimit(query));
    },
  };
}

function keyValue(docs: Docs): KeyValue {
  return {
    async get<T>(key: string) {
      const doc = docs.get(key);
      return doc === undefined ? undefined : decodeDocument<T>(doc);
    },
    async set(key, value) {
      docs.set(key, encodeDocument(value));
    },
    async delete(key) {
      docs.delete(key);
    },
  };
}

function ticketRepo(docs: Docs): TicketRepo {
  return {
    ...repo<Ticket>(docs),
    async listOpen() {
      return [...docs.values()]
        .map((s) => decodeDocument<Ticket>(s))
        .filter((t) => t.status === 'open')
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || cmp(a.id, b.id));
    },
  };
}

function txOver(d: Data): Tx {
  const rowId = (e: Pick<Effect, 'kind' | 'key'>) => `${e.kind}\u0000${e.key}`;
  const read = (id: string) => {
    const row = d.effects.get(id);
    return row === undefined ? undefined : decodeDocument<StoredEffect>(row);
  };
  const write = (row: StoredEffect) => d.effects.set(rowId(row), encodeDocument(row));
  const rows = () =>
    [...d.effects.values()]
      .map((s) => decodeDocument<StoredEffect>(s))
      .sort((a, b) => a.seq - b.seq);
  /** The stored row, if it still has the generation the caller saw. */
  const current = (effect: StoredEffect) => {
    const row = read(rowId(effect));
    return row && row.generation === effect.generation ? row : undefined;
  };

  return {
    triggers: repo(d.triggers),
    threads: repo(d.threads),
    tickets: ticketRepo(d.tickets),
    decisions: decisionRepo(d.decisions),
    dispositions: repo(d.dispositions),
    toolCalls: repo(d.toolCalls),
    kv: keyValue(d.kv),
    effects: {
      async enqueue(effects, now) {
        for (const { notBefore, ...effect } of effects) {
          const existing = read(rowId(effect));
          if (!existing) d.seq += 1;
          write({
            ...effect,
            seq: existing?.seq ?? d.seq,
            generation: existing ? existing.generation + 1 : 0,
            attempts: 0,
            dueAt: notBefore ?? now,
          } as StoredEffect);
        }
      },
      async due(now, limit) {
        const waiting = new Set<string>();
        const due: StoredEffect[] = [];
        for (const row of rows()) {
          if (due.length >= limit) break;
          if (row.dueAt === null) continue; // parked rows don't hold their orderKey
          if (row.orderKey !== undefined) {
            if (waiting.has(row.orderKey)) continue;
            waiting.add(row.orderKey);
          }
          if (row.dueAt <= now) due.push(row);
        }
        return due;
      },
      async nextDueAt() {
        let next: Date | null = null;
        for (const row of rows()) {
          if (row.dueAt !== null && (next === null || row.dueAt < next)) next = row.dueAt;
        }
        return next;
      },
      async parked(limit) {
        return rows()
          .filter((row) => row.dueAt === null)
          .slice(0, limit);
      },
      async complete(effect) {
        if (current(effect)) d.effects.delete(rowId(effect));
      },
      async fail(effect, error, retryAt) {
        const row = current(effect);
        if (row) write({ ...row, attempts: row.attempts + 1, lastError: error, dueAt: retryAt });
      },
      async postpone(effect, until) {
        const row = current(effect);
        if (row) write({ ...row, dueAt: until });
      },
    },
  };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
