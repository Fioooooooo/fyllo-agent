import { type Decision, encodeDocument, LeaseLostError, type Store } from '@fyllo-agent/core';
import { storeContract } from '@fyllo-agent/testing/contract';
import pg from 'pg';
import { afterAll, describe, expect, test } from 'vitest';
import { pgliteDatabase } from './__tests__/pglite-pool.js';
import { type PgClient, type PgPool, postgresStore } from './postgres-store.js';
import { migrations } from './schema.js';

const lite = await pgliteDatabase();
afterAll(() => lite.close());
let schemas = 0;

// The contract on PGlite: always. A fresh Postgres schema per test keeps tests apart.
storeContract('postgresStore on PGlite', async () => {
  const schema = `contract_${++schemas}`;
  return {
    open: async ({ clock } = {}) =>
      postgresStore({ pool: lite.pool(), schema, ...(clock ? { clock } : {}) }),
    cleanup: async () => drop(lite.pool(), schema),
  };
});

// The contract on a real server: set FYLLO_PG_URL, e.g. postgres://localhost/fyllo_test.
const url = process.env.FYLLO_PG_URL;
if (url) {
  const pools: pg.Pool[] = [];
  afterAll(() => Promise.all(pools.map((p) => p.end())));
  storeContract('postgresStore on PostgreSQL', async () => {
    const schema = `contract_${process.pid}_${++schemas}`;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pools.push(pool);
    return {
      open: async ({ clock } = {}) => postgresStore({ pool, schema, ...(clock ? { clock } : {}) }),
      cleanup: async () => drop(pool, schema),
    };
  });
} else {
  test.skip('postgresStore on PostgreSQL: set FYLLO_PG_URL to run the contract on a real server', () => {});
}

async function drop(pool: PgPool, schema: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`drop schema if exists "${schema}" cascade`);
  } finally {
    client.release();
  }
}

async function sql(pool: PgPool, text: string): Promise<Record<string, unknown>[]> {
  const client = await pool.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    client.release();
  }
}

describe('postgresStore', () => {
  test('a pg Pool fits the pool option', () => {
    const pool: PgPool = new pg.Pool({ connectionString: 'postgres://unused' });
    expect(typeof pool.connect).toBe('function');
    void (pool as pg.Pool).end();
  });

  test('the schema is created on first use, once; a newer schema is refused', async () => {
    const schema = `migrate_${++schemas}`;
    const store = postgresStore({ pool: lite.pool(), schema });
    expect(await store.transaction((tx) => tx.decisions.get('d1'))).toBeUndefined();
    await postgresStore({ pool: lite.pool(), schema }).transaction(async () => undefined);
    expect(await sql(lite.pool(), `select version from "${schema}".schema_version`)).toEqual([
      { version: migrations.length },
    ]);

    await sql(
      lite.pool(),
      `update "${schema}".schema_version set version = ${migrations.length + 1}`,
    );
    await expect(
      postgresStore({ pool: lite.pool(), schema }).transaction(async () => 1),
    ).rejects.toThrow('is newer than this @fyllo-agent/store-postgres');
    await drop(lite.pool(), schema);
  });

  test('an older schema is upgraded in place; its decisions become listable', async () => {
    const schema = `upgrade_${++schemas}`;
    const d1: Decision = {
      id: 'd1',
      kind: 'would_accept',
      triggers: [],
      by: 'engine',
      playbook: 'bugfix',
      reason: 'observe',
      at: new Date('2026-12-01T09:00:00.000Z'),
    };
    await sql(lite.pool(), `create schema "${schema}"`);
    await sql(lite.pool(), (migrations[0] as string).replaceAll('$schema', `"${schema}"`));
    await sql(lite.pool(), `create table "${schema}".schema_version (version integer not null)`);
    await sql(lite.pool(), `insert into "${schema}".schema_version values (1)`);
    const client = await lite.pool().connect();
    try {
      await client.query(`insert into "${schema}".decision_doc (id, doc) values ($1, $2)`, [
        'd1',
        encodeDocument(d1),
      ]);
    } finally {
      client.release();
    }
    const store = postgresStore({ pool: lite.pool(), schema });
    expect(
      await store.transaction((tx) =>
        tx.decisions.list({ kinds: ['would_accept'], playbook: 'bugfix' }),
      ),
    ).toEqual([d1]);
    await drop(lite.pool(), schema);
  });

  test('an invalid schema name is refused', () => {
    expect(() => postgresStore({ pool: lite.pool(), schema: 'x; drop table y' })).toThrow(
      'use letters',
    );
  });

  test('a serialization failure retries the whole transaction', async () => {
    const schema = `retry_${++schemas}`;
    await postgresStore({ pool: lite.pool(), schema }).transaction(async () => undefined); // migrate
    let failures = 1;
    const flaky: PgPool = {
      async connect() {
        const client = await lite.pool().connect();
        let serializable = false; // only store transactions, not the migration
        return {
          release: (d) => client.release(d),
          async query(text, values) {
            if (text.startsWith('begin isolation level serializable')) serializable = true;
            if (text === 'commit' && serializable && failures > 0) {
              failures -= 1;
              await client.query('rollback');
              throw Object.assign(new Error('could not serialize access'), { code: '40001' });
            }
            return client.query(text, values);
          },
        } satisfies PgClient;
      },
    };
    const store = postgresStore({ pool: flaky, schema });
    let runs = 0;
    const result = await store.transaction(async (tx) => {
      runs += 1;
      await tx.decisions.put({
        id: 'd1',
        kind: 'ignore',
        triggers: [],
        by: 'engine',
        reason: 'r',
        at: new Date(),
      });
      return 'ok';
    });
    expect([result, runs]).toEqual(['ok', 2]);
    expect(await store.transaction((tx) => tx.decisions.get('d1'))).toMatchObject({ id: 'd1' });
    await drop(lite.pool(), schema);
  });
});

describe('the lease on the database clock', () => {
  /** A pool that can stall (connect waits) like an engine in a long pause. */
  function stallable(pool: PgPool) {
    let resume: (() => void) | undefined;
    let stalled: Promise<void> | undefined;
    return {
      pool: {
        async connect() {
          if (stalled) await stalled;
          return pool.connect();
        },
      } satisfies PgPool,
      stall() {
        stalled = new Promise((resolve) => {
          resume = resolve;
        });
      },
      resume() {
        stalled = undefined;
        resume?.();
      },
    };
  }

  test('a stalled holder is taken over after the ttl and fenced when it wakes', async () => {
    const schema = `lease_${++schemas}`;
    const slow = stallable(lite.pool());
    const a: Store = postgresStore({ pool: slow.pool, schema });
    const b: Store = postgresStore({ pool: lite.pool(), schema });
    const ttlMs = 300;
    const held = await a.acquireLease('engine', { owner: 'A', ttlMs });

    const abort = new AbortController();
    const waiting = b.acquireLease('engine', { owner: 'B', ttlMs, signal: abort.signal });
    await new Promise((resolve) => setTimeout(resolve, ttlMs * 2)); // A renews meanwhile
    expect(await sql(lite.pool(), `select owner from "${schema}".lease`)).toEqual([{ owner: 'A' }]);

    slow.stall(); // A stops renewing
    const taken = await waiting;
    expect(taken.owner).toBe('B');

    slow.resume();
    await expect(a.transaction(async () => 'write')).rejects.toBeInstanceOf(LeaseLostError);
    await held.lost; // A was told
    expect(await b.transaction(async () => 'write')).toBe('write');
    await b.close();
    await a.close();
    await drop(lite.pool(), schema);
  }, 10_000);
});
