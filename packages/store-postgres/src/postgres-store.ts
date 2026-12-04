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
import { migrations } from './schema.js';

/**
 * The part of a `pg` `Pool` the store uses. A `new Pool(…)` from `pg` fits as is; tests pass
 * other implementations (PGlite).
 */
export interface PgPool {
  connect(): Promise<PgClient>;
}

export interface PgClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  /** `true` (or an error): the connection is broken; the pool discards it. */
  release(destroy?: boolean | Error): void;
}

export interface PostgresStoreOptions {
  /** Your connection pool, e.g. `new Pool({ connectionString })` from `pg`. `close()` doesn't end it. */
  pool: PgPool;
  /** The Postgres schema for Fyllo's tables, created if missing. Default `fyllo`. */
  schema?: string;
  /**
   * Clock for lease expiry. Default: the database server's clock, so engines on machines
   * with skewed clocks agree. Tests pass a fake clock.
   */
  clock?: () => Date;
  /** Attempts for a transaction that hits a serialization failure or deadlock. Default 5. */
  maxAttempts?: number;
}

/** SQLSTATEs worth retrying the whole transaction for. */
const RETRYABLE = new Set(['40001', '40P01']);

/**
 * A `Store` on PostgreSQL: `SERIALIZABLE` transactions, run one at a time per store, retried on
 * serialization failures. Several engines may share the database; the engine lease (a row
 * with an expiry, design 02) keeps one active, and every transaction locks the lease row
 * (`FOR SHARE`), so a takeover waits for in-flight commits and the old engine is fenced.
 * The schema is created or migrated on first use.
 */
export function postgresStore(options: PostgresStoreOptions): Store {
  const { pool } = options;
  const name = options.schema ?? 'fyllo';
  const schema = quoteIdent(name);
  const maxAttempts = options.maxAttempts ?? 5;
  const leases = new Set<HeldLease>();
  const q = queries(schema);
  let ready: Promise<void> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  const init = () => {
    ready ??= migrate(pool, schema, name).catch((error) => {
      ready = undefined; // try again on the next call
      throw error;
    });
    return ready;
  };

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = tail.then(fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** `BEGIN … COMMIT` on one connection; rolled back when `fn` throws; retried on 40001/40P01. */
  async function inTransaction<T>(
    isolation: 'serializable' | 'read committed',
    fn: (client: PgClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      if (closed) throw new Error('store is closed');
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query(`begin isolation level ${isolation}`);
        const result = await fn(client);
        await client.query('commit');
        return result;
      } catch (error) {
        try {
          await client.query('rollback');
        } catch {
          broken = true;
        }
        if (attempt < maxAttempts && RETRYABLE.has(sqlState(error))) continue;
        throw error;
      } finally {
        client.release(broken);
      }
    }
  }

  return {
    async transaction(fn) {
      await init();
      return serial(() =>
        inTransaction('serializable', async (client) => {
          await checkFence(leases, (name) => q.leaseOwnerForShare(client, name));
          return fn(q.tx(client));
        }),
      );
    },

    async acquireLease(name, leaseOptions) {
      if (closed) throw new Error('store is closed');
      await init();
      // Claims and renewals don't queue behind transactions: a renewal must not be late.
      const lease = await holdLease(
        name,
        leaseOptions,
        {
          claim: (n, owner, expiresAt, now) =>
            inTransaction('read committed', (client) =>
              options.clock
                ? q.claimAt(client, n, owner, expiresAt, now)
                : q.claimServerTime(client, n, owner, expiresAt.getTime() - now.getTime()),
            ),
          release: (n, owner) =>
            inTransaction('read committed', (client) => q.release(client, n, owner)),
        },
        options.clock,
      );
      leases.add(lease);
      return lease;
    },

    async close() {
      if (closed) return;
      for (const lease of leases) await lease.dispose();
      await serial(async () => {
        closed = true;
      });
    },
  };
}

/** Creates the schema and applies pending migrations, one migrator at a time. */
async function migrate(pool: PgPool, schema: string, name: string): Promise<void> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('begin');
    // Engines starting together: the first one migrates, the others wait and find it done.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`fyllo-migrate:${schema}`]);
    // Only when missing: `create schema if not exists` needs CREATE on the database even when
    // the schema exists, and a production role may have been given just its own schema.
    const exists = await client.query('select 1 from pg_namespace where nspname = $1', [name]);
    if (exists.rows.length === 0) await client.query(`create schema ${schema}`);
    await client.query(
      `create table if not exists ${schema}.schema_version (version integer not null)`,
    );
    const { rows } = await client.query(`select version from ${schema}.schema_version`);
    const from = rows.length > 0 ? Number(rows[0]?.version) : 0;
    if (from > migrations.length) {
      throw new Error(
        `database schema version ${from} is newer than this @fyllo-agent/store-postgres (${migrations.length})`,
      );
    }
    for (let v = from; v < migrations.length; v++) {
      await client.query((migrations[v] as string).replaceAll('$schema', schema));
    }
    if (rows.length === 0) {
      await client.query(`insert into ${schema}.schema_version (version) values ($1)`, [
        migrations.length,
      ]);
    } else if (from < migrations.length) {
      await client.query(`update ${schema}.schema_version set version = $1`, [migrations.length]);
    }
    await client.query('commit');
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      broken = true;
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

function queries(schema: string) {
  const t = (name: string) => `${schema}.${name}`;

  const docRepo = <T extends { id: string }>(
    client: PgClient,
    table: string,
  ): Repo<T['id'], T> => ({
    async get(id) {
      const { rows } = await client.query(`select doc from ${t(table)} where id = $1`, [id]);
      return rows[0] ? decodeDocument<T>(String(rows[0].doc)) : undefined;
    },
    async put(doc) {
      await client.query(
        `insert into ${t(table)} (id, doc) values ($1, $2) on conflict (id) do update set doc = excluded.doc`,
        [doc.id, encodeDocument(doc)],
      );
    },
  });

  const decisions = (client: PgClient): DecisionRepo => ({
    ...docRepo<Decision>(client, 'decision_doc'),
    async put(decision) {
      await client.query(
        `insert into ${t('decision_doc')} (id, doc, kind, playbook, at) values ($1, $2, $3, $4, $5)
         on conflict (id) do update set doc = excluded.doc, kind = excluded.kind,
           playbook = excluded.playbook, at = excluded.at`,
        [
          decision.id,
          encodeDocument(decision),
          decision.kind,
          decision.playbook ?? null,
          decision.at,
        ],
      );
    },
    async list(query = {}) {
      const where: string[] = [];
      const params: unknown[] = [];
      const param = (value: unknown) => {
        params.push(value);
        return `$${params.length}`;
      };
      if (query.kinds) where.push(`kind = any(${param(query.kinds)}::text[])`);
      if (query.playbook !== undefined) where.push(`playbook = ${param(query.playbook)}`);
      if (query.since) where.push(`at >= ${param(query.since)}`);
      if (query.before) where.push(`at < ${param(query.before)}`);
      const { rows } = await client.query(
        `select doc from ${t('decision_doc')} ${where.length ? `where ${where.join(' and ')}` : ''}
         order by at desc, id desc limit ${param(decisionLimit(query))}`,
        params,
      );
      return rows.map((r) => decodeDocument<Decision>(String(r.doc)));
    },
  });

  const kv = (client: PgClient): KeyValue => ({
    async get<T>(key: string) {
      const { rows } = await client.query(`select value from ${t('kv')} where key = $1`, [key]);
      return rows[0] ? decodeDocument<T>(String(rows[0].value)) : undefined;
    },
    async set(key, value) {
      await client.query(
        `insert into ${t('kv')} (key, value) values ($1, $2)
         on conflict (key) do update set value = excluded.value`,
        [key, encodeDocument(value)],
      );
    },
    async delete(key) {
      await client.query(`delete from ${t('kv')} where key = $1`, [key]);
    },
  });

  const tickets = (client: PgClient): TicketRepo => ({
    ...docRepo<Ticket>(client, 'ticket_doc'),
    async put(ticket) {
      await client.query(
        `insert into ${t('ticket_doc')} (id, doc, status, created_at) values ($1, $2, $3, $4)
         on conflict (id) do update set doc = excluded.doc, status = excluded.status, created_at = excluded.created_at`,
        [ticket.id, encodeDocument(ticket), ticket.status, ticket.createdAt],
      );
    },
    async listOpen() {
      const { rows } = await client.query(
        `select doc from ${t('ticket_doc')} where status = 'open' order by created_at, id`,
      );
      return rows.map((r) => decodeDocument<Ticket>(String(r.doc)));
    },
  });

  const toStored = (row: Record<string, unknown>): StoredEffect => {
    const effect = {
      kind: row.kind,
      key: row.key,
      payload: decodeDocument(String(row.payload)),
      seq: Number(row.seq),
      generation: Number(row.generation),
      attempts: Number(row.attempts),
      dueAt: row.due_at === null ? null : new Date(row.due_at as Date | string),
    } as StoredEffect;
    if (row.order_key !== null) effect.orderKey = String(row.order_key);
    if (row.last_error !== null) effect.lastError = String(row.last_error);
    return effect;
  };

  const effects = (client: PgClient): Tx['effects'] => ({
    async enqueue(list: Effect[], now) {
      for (const effect of list) {
        // Insert, or re-enqueue: same seq, new generation, attempts reset, due again.
        await client.query(
          `insert into ${t('effect')} (kind, key, payload, order_key, seq, generation, attempts, due_at, last_error)
           values ($1, $2, $3, $4, nextval('${t('effect_seq')}'), 0, 0, $5, null)
           on conflict (kind, key) do update set payload = excluded.payload, order_key = excluded.order_key,
             generation = ${t('effect')}.generation + 1, attempts = 0, due_at = excluded.due_at, last_error = null`,
          [
            effect.kind,
            effect.key,
            encodeDocument(effect.payload),
            effect.orderKey ?? null,
            effect.notBefore ?? now,
          ],
        );
      }
    },
    async due(now, limit) {
      const { rows } = await client.query(
        `select * from ${t('effect')} e
         where e.due_at is not null and e.due_at <= $1
           and (e.order_key is null or not exists (
             select 1 from ${t('effect')} p
             where p.order_key = e.order_key and p.due_at is not null and p.seq < e.seq))
         order by e.seq limit $2`,
        [now, limit],
      );
      return rows.map(toStored);
    },
    async nextDueAt() {
      const { rows } = await client.query(
        `select min(due_at) as at from ${t('effect')} where due_at is not null`,
      );
      const at = rows[0]?.at;
      return at === null || at === undefined ? null : new Date(at as Date | string);
    },
    async parked(limit) {
      const { rows } = await client.query(
        `select * from ${t('effect')} where due_at is null order by seq limit $1`,
        [limit],
      );
      return rows.map(toStored);
    },
    async complete(e) {
      await client.query(
        `delete from ${t('effect')} where kind = $1 and key = $2 and generation = $3`,
        [e.kind, e.key, e.generation],
      );
    },
    async fail(e, error, retryAt) {
      await client.query(
        `update ${t('effect')} set attempts = attempts + 1, last_error = $1, due_at = $2
         where kind = $3 and key = $4 and generation = $5`,
        [error, retryAt, e.kind, e.key, e.generation],
      );
    },
    async postpone(e, until) {
      await client.query(
        `update ${t('effect')} set due_at = $1 where kind = $2 and key = $3 and generation = $4`,
        [until, e.kind, e.key, e.generation],
      );
    },
  });

  const claim = `insert into ${t('lease')} (name, owner, expires_at) values ($1, $2, EXPIRES)
    on conflict (name) do update set owner = excluded.owner, expires_at = excluded.expires_at
    where ${t('lease')}.owner = excluded.owner or ${t('lease')}.expires_at <= NOW`;

  return {
    tx: (client: PgClient): Tx => ({
      triggers: docRepo<Trigger>(client, 'trigger_doc'),
      threads: docRepo<Thread>(client, 'thread_doc'),
      tickets: tickets(client),
      decisions: decisions(client),
      dispositions: docRepo<DispositionRecord>(client, 'disposition_doc'),
      toolCalls: docRepo<ToolCall>(client, 'tool_call_doc'),
      effects: effects(client),
      kv: kv(client),
    }),
    /** The holder, with a share lock: a takeover's update waits until this transaction ends. */
    async leaseOwnerForShare(client: PgClient, name: string): Promise<string | undefined> {
      const { rows } = await client.query(
        `select owner from ${t('lease')} where name = $1 for share`,
        [name],
      );
      return rows[0] ? String(rows[0].owner) : undefined;
    },
    async claimAt(client: PgClient, name: string, owner: string, expiresAt: Date, now: Date) {
      const sql = claim.replace('EXPIRES', '$3').replace('NOW', '$4');
      return ((await client.query(sql, [name, owner, expiresAt, now])).rowCount ?? 0) > 0;
    },
    /** Expiry on the database server's clock. */
    async claimServerTime(client: PgClient, name: string, owner: string, ttlMs: number) {
      const sql = claim
        .replace('EXPIRES', `clock_timestamp() + $3 * interval '1 millisecond'`)
        .replace('NOW', 'clock_timestamp()');
      return ((await client.query(sql, [name, owner, ttlMs])).rowCount ?? 0) > 0;
    },
    async release(client: PgClient, name: string, owner: string) {
      await client.query(`delete from ${t('lease')} where name = $1 and owner = $2`, [name, owner]);
    },
  };
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
    throw new Error(
      `schema '${name}': use letters, digits and underscores, not starting with a digit`,
    );
  }
  return `"${name}"`;
}

function sqlState(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
}
