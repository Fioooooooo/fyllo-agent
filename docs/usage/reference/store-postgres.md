# `@fyllo-agent/store-postgres` reference

A `Store` on PostgreSQL, for production: the engine and its standbys can run on different machines and share one database. Use [`@fyllo-agent/store-sqlite`](store-sqlite.md) when everything runs on one machine.

```bash
pnpm add @fyllo-agent/core @fyllo-agent/store-postgres pg
```

Requires Node.js 22.13 or later. The package has no dependency on a Postgres driver: you pass a connection pool, and a `Pool` from [`pg`](https://node-postgres.com) fits as is.

## `postgresStore(options): Store`

```ts
import { createFramework } from '@fyllo-agent/core';
import { postgresStore } from '@fyllo-agent/store-postgres';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const store = postgresStore({ pool });
const fyllo = createFramework({ store, /* runtime, sources, gate, playbooks */ });

// On shutdown: stop the engine, then close the store, then end your pool.
await fyllo.stop();
await store.close();
await pool.end();
```

| Option | Default | Meaning |
|---|---|---|
| `pool` | required | Your connection pool. The store takes a connection per transaction and returns it. `store.close()` doesn't end the pool; you do. |
| `schema` | `'fyllo'` | The Postgres schema that holds Fyllo's tables. Letters, digits and underscores, not starting with a digit; case-sensitive. Use different schemas to keep several Fyllo applications in one database. |
| `clock` | the database server's clock | Clock for lease expiry. Leave it unset in production. Tests pass a fake clock. |
| `maxAttempts` | `5` | How often a transaction runs before a serialization failure or deadlock is passed on as an error. |

A pool of 2–4 connections is enough: the store runs one transaction at a time, and the lease renewal needs one more connection.

Any object with the same shape works as `pool`, which the exported types describe:

```ts
interface PgPool {
  connect(): Promise<PgClient>;
}
interface PgClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(destroy?: boolean | Error): void;
}
```

## The schema

On the first transaction or lease, the store creates its schema if it doesn't exist and applies the migrations that this version adds. The table `<schema>.schema_version` records the version. When several engines start at once, one migrates and the others wait for it. A schema written by a newer version of the package is refused with an error rather than changed.

The database role needs one of:

- `CREATE` on the database, so the store can create the schema; or
- a schema created for it beforehand, with `CREATE` and `USAGE` on that schema (for example, a schema the role owns).

Documents are stored as JSON text, one table per kind (`trigger_doc`, `thread_doc`, `ticket_doc`, `decision_doc`, `disposition_doc`), plus the effect queue (`effect`), the lease (`lease`) and Source state (`kv`). Read them for debugging if you need to. Don't write to them while an engine runs.

## Transactions, the lease and fencing

- Each transaction is `SERIALIZABLE`. Transactions on one store run one at a time. A transaction that hits a serialization failure (`40001`) or a deadlock (`40P01`) runs again from the start, up to `maxAttempts` times.
- The engine lease (see `Store.acquireLease` in the [core reference](core.md#store)) is a row in the `lease` table. Its expiry uses the database server's clock, so engines on machines whose clocks disagree still agree on when a lease has expired.
- A standby waits for the lease. If the active engine stops renewing it (it crashed, its machine paused, or it lost the network for longer than the ttl), a standby takes over once the lease expires.
- Every transaction checks the lease row and holds a share lock on it until it commits. A takeover therefore waits for the old engine's in-flight commit. After the takeover, the old engine's next transaction fails with `LeaseLostError` and `lease.lost` resolves. It can't change anything. The application should exit and let its supervisor restart it as a standby.

## Testing

The package's tests run on [PGlite](https://pglite.dev), an in-process Postgres, on every check:

- the shared store contract (the `storeContract` suite from `@fyllo-agent/testing/contract`);
- a full engine across a restart;
- a crash test: an engine process is killed with `SIGKILL` while its worker is mid-turn, and a new process on the same data recovers the ticket with a recovery note and sends every message exactly once (with an idempotent Source, as the Source rules require).

To also run the contract and the crash test against a real server, set `FYLLO_PG_URL`:

```bash
FYLLO_PG_URL=postgres://localhost/fyllo_test pnpm test
```

Each test creates and drops its own schema in that database.

To test your application, use `memoryStore()` from `@fyllo-agent/testing`, or a `postgresStore` on a throwaway schema if you need the real database.

## `migrations`

The schema as an array of SQL scripts, in order, with `$schema` in place of the schema name. Exported for tooling that inspects or prepares databases; applications don't need it.
