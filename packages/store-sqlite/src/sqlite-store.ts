import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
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
import { migrations } from './schema.js';

export interface SqliteStoreOptions {
  /** Database file. Created with its directory's permissions if it doesn't exist. `':memory:'` works for experiments. */
  path: string;
  /** Clock for lease expiry. Default: the system clock. */
  clock?: () => Date;
  /** How long a write waits for another process's write lock. Default 5000 ms. */
  busyTimeoutMs?: number;
}

/**
 * A `Store` on `node:sqlite` for one machine: WAL mode, `synchronous = FULL`, every
 * transaction `BEGIN IMMEDIATE`. Several processes may open the same file; the engine lease
 * keeps one of them active. Opening the file applies pending schema migrations.
 *
 * Transactions on one store run one at a time. Don't do I/O inside a transaction: the write
 * lock is held until it ends.
 */
export function sqliteStore(options: SqliteStoreOptions): Store {
  const clock = options.clock ?? (() => new Date());
  const db = new DatabaseSync(options.path);
  db.exec(`pragma busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`);
  db.exec('pragma journal_mode = wal');
  db.exec('pragma synchronous = full');
  db.exec('pragma foreign_keys = on');
  migrate(db);

  const leases = new Set<HeldLease>();
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = tail.then(fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Runs `fn` inside `BEGIN IMMEDIATE … COMMIT`, rolling back when it throws. */
  async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (closed) throw new Error('store is closed');
    db.exec('begin immediate');
    try {
      const result = await fn();
      db.exec('commit');
      return result;
    } catch (error) {
      try {
        db.exec('rollback');
      } catch {
        // SQLite already rolled back (e.g. after SQLITE_FULL); keep the original error.
      }
      throw error;
    }
  }

  const q = queries(db);

  return {
    transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      return serial(() =>
        inTransaction(async () => {
          await checkFence(leases, async (name) => q.leaseOwner(name));
          return fn(q.tx);
        }),
      );
    },

    async acquireLease(name, leaseOptions) {
      if (closed) throw new Error('store is closed');
      const lease = await holdLease(
        name,
        leaseOptions,
        {
          claim: (n, owner, expiresAt, now) =>
            serial(() => inTransaction(async () => q.claimLease(n, owner, expiresAt, now))),
          release: (n, owner) => serial(() => inTransaction(async () => q.releaseLease(n, owner))),
        },
        clock,
      );
      leases.add(lease);
      return lease;
    },

    async close() {
      if (closed) return;
      for (const lease of leases) await lease.dispose();
      await serial(async () => {
        closed = true;
        db.close();
      });
    },
  };
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('pragma user_version').get() as { user_version: number };
  const from = row.user_version;
  if (from > migrations.length) {
    throw new Error(
      `database schema version ${from} is newer than this @fyllo-agent/store-sqlite (${migrations.length})`,
    );
  }
  for (let v = from; v < migrations.length; v++) {
    db.exec('begin immediate');
    try {
      db.exec(migrations[v] as string);
      db.exec(`pragma user_version = ${v + 1}`);
      db.exec('commit');
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  }
}

interface EffectRow {
  kind: string;
  key: string;
  payload: string;
  order_key: string | null;
  seq: number;
  generation: number;
  attempts: number;
  due_at: number | null;
  last_error: string | null;
}

function queries(db: DatabaseSync) {
  const docRepo = <T extends { id: string }>(table: string): Repo<T['id'], T> => {
    const get = db.prepare(`select doc from ${table} where id = ?`);
    const put = db.prepare(
      `insert into ${table} (id, doc) values (?, ?) on conflict (id) do update set doc = excluded.doc`,
    );
    return {
      async get(id) {
        const row = get.get(id) as { doc: string } | undefined;
        return row ? decodeDocument<T>(row.doc) : undefined;
      },
      async put(doc) {
        put.run(doc.id, encodeDocument(doc));
      },
    };
  };

  const listOpen = db.prepare(
    `select doc from ticket_doc where status = 'open' order by created_at, id`,
  );
  const tickets: TicketRepo = {
    ...docRepo<Ticket>('ticket_doc'),
    async listOpen() {
      return (listOpen.all() as { doc: string }[]).map((r) => decodeDocument<Ticket>(r.doc));
    },
  };

  const decisions: DecisionRepo = {
    ...docRepo<Decision>('decision_doc'),
    async list(query = {}) {
      // ISO strings of one format order like the instants they encode.
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (query.kinds) {
        where.push(`kind in (select value from json_each(?))`);
        params.push(JSON.stringify(query.kinds));
      }
      if (query.playbook !== undefined) {
        where.push('playbook = ?');
        params.push(query.playbook);
      }
      if (query.since) {
        where.push('at >= ?');
        params.push(query.since.toISOString());
      }
      if (query.before) {
        where.push('at < ?');
        params.push(query.before.toISOString());
      }
      params.push(decisionLimit(query));
      const sql = `select doc from decision_doc ${where.length ? `where ${where.join(' and ')}` : ''}
        order by at desc, id desc limit ?`;
      return (db.prepare(sql).all(...params) as { doc: string }[]).map((r) =>
        decodeDocument<Decision>(r.doc),
      );
    },
  };

  const kvGet = db.prepare('select value from kv where key = ?');
  const kvSet = db.prepare(
    'insert into kv (key, value) values (?, ?) on conflict (key) do update set value = excluded.value',
  );
  const kvDelete = db.prepare('delete from kv where key = ?');

  const s = {
    get: db.prepare('select * from effect where kind = ? and key = ?'),
    nextSeq: db.prepare(
      `update counter set value = value + 1 where name = 'effect_seq' returning value`,
    ),
    insert: db.prepare(
      `insert into effect (kind, key, payload, order_key, seq, generation, attempts, due_at, last_error)
       values (?, ?, ?, ?, ?, 0, 0, ?, null)`,
    ),
    reenqueue: db.prepare(
      `update effect set payload = ?, order_key = ?, generation = generation + 1, attempts = 0,
         due_at = ?, last_error = null
       where kind = ? and key = ?`,
    ),
    due: db.prepare(
      `select * from effect e
       where e.due_at is not null and e.due_at <= ?
         and (e.order_key is null or not exists (
           select 1 from effect p
           where p.order_key = e.order_key and p.due_at is not null and p.seq < e.seq))
       order by e.seq limit ?`,
    ),
    nextDueAt: db.prepare('select min(due_at) as at from effect where due_at is not null'),
    parked: db.prepare('select * from effect where due_at is null order by seq limit ?'),
    complete: db.prepare('delete from effect where kind = ? and key = ? and generation = ?'),
    fail: db.prepare(
      `update effect set attempts = attempts + 1, last_error = ?, due_at = ?
       where kind = ? and key = ? and generation = ?`,
    ),
    postpone: db.prepare(
      'update effect set due_at = ? where kind = ? and key = ? and generation = ?',
    ),
    leaseOwner: db.prepare('select owner from lease where name = ?'),
    claimLease: db.prepare(
      `insert into lease (name, owner, expires_at) values (?, ?, ?)
       on conflict (name) do update set owner = excluded.owner, expires_at = excluded.expires_at
       where lease.owner = excluded.owner or lease.expires_at <= ?`,
    ),
    releaseLease: db.prepare('delete from lease where name = ? and owner = ?'),
  };

  const toStored = (row: EffectRow): StoredEffect => {
    const effect = {
      kind: row.kind,
      key: row.key,
      payload: decodeDocument(row.payload),
      seq: row.seq,
      generation: row.generation,
      attempts: row.attempts,
      dueAt: row.due_at === null ? null : new Date(row.due_at),
    } as StoredEffect;
    if (row.order_key !== null) effect.orderKey = row.order_key;
    if (row.last_error !== null) effect.lastError = row.last_error;
    return effect;
  };
  const rows = (stmt: { all(...p: SQLInputValue[]): unknown[] }, ...params: SQLInputValue[]) =>
    (stmt.all(...params) as unknown as EffectRow[]).map(toStored);

  const tx: Tx = {
    triggers: docRepo<Trigger>('trigger_doc'),
    threads: docRepo<Thread>('thread_doc'),
    tickets,
    decisions,
    dispositions: docRepo<DispositionRecord>('disposition_doc'),
    toolCalls: docRepo<ToolCall>('tool_call_doc'),
    kv: {
      async get<T>(key: string) {
        const row = kvGet.get(key) as { value: string } | undefined;
        return row ? decodeDocument<T>(row.value) : undefined;
      },
      async set(key, value) {
        kvSet.run(key, encodeDocument(value));
      },
      async delete(key) {
        kvDelete.run(key);
      },
    },
    effects: {
      async enqueue(effects: Effect[], now) {
        for (const effect of effects) {
          const payload = encodeDocument(effect.payload);
          const orderKey = effect.orderKey ?? null;
          const dueAt = (effect.notBefore ?? now).getTime();
          if (s.get.get(effect.kind, effect.key)) {
            s.reenqueue.run(payload, orderKey, dueAt, effect.kind, effect.key);
          } else {
            const { value } = s.nextSeq.get() as { value: number };
            s.insert.run(effect.kind, effect.key, payload, orderKey, value, dueAt);
          }
        }
      },
      async due(now, limit) {
        return rows(s.due, now.getTime(), limit);
      },
      async nextDueAt() {
        const { at } = s.nextDueAt.get() as { at: number | null };
        return at === null ? null : new Date(at);
      },
      async parked(limit) {
        return rows(s.parked, limit);
      },
      async complete(e) {
        s.complete.run(e.kind, e.key, e.generation);
      },
      async fail(e, error, retryAt) {
        s.fail.run(error, retryAt?.getTime() ?? null, e.kind, e.key, e.generation);
      },
      async postpone(e, until) {
        s.postpone.run(until.getTime(), e.kind, e.key, e.generation);
      },
    },
  };

  return {
    tx,
    leaseOwner(name: string): string | undefined {
      return (s.leaseOwner.get(name) as { owner: string } | undefined)?.owner;
    },
    claimLease(name: string, owner: string, expiresAt: Date, now: Date): boolean {
      return s.claimLease.run(name, owner, expiresAt.getTime(), now.getTime()).changes > 0;
    },
    releaseLease(name: string, owner: string): void {
      s.releaseLease.run(name, owner);
    },
  };
}
