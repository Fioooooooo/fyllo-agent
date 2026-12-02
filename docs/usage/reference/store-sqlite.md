# `@fyllo-agent/store-sqlite` reference

A `Store` on Node.js's built-in `node:sqlite`, for an application that runs on one machine. No third-party dependencies. Use it for local development, single-user trials and small deployments; use [`@fyllo-agent/store-postgres`](store-postgres.md) when the engine and its standby run on different machines.

```bash
pnpm add @fyllo-agent/core @fyllo-agent/store-sqlite
```

Requires Node.js 22.13 or later.

## `sqliteStore(options): Store`

```ts
import { createFramework } from '@fyllo-agent/core';
import { sqliteStore } from '@fyllo-agent/store-sqlite';

const store = sqliteStore({ path: './data/fyllo.db' });
const fyllo = createFramework({ store, /* runtime, sources, gate, playbooks */ });
```

| Option | Default | Meaning |
|---|---|---|
| `path` | required | Database file. Its directory must exist. `':memory:'` gives a throwaway database. |
| `clock` | system clock | Clock for lease expiry. Tests pass a fake clock. |
| `busyTimeoutMs` | `5000` | How long a write waits for another process's write lock. |

What it does when it opens the file:

- Creates the tables, or applies the schema migrations this version adds. `PRAGMA user_version` records the schema version. A file written by a newer version is refused with an error rather than changed.
- Uses WAL mode with `synchronous = FULL`, so a committed decision survives a process crash and a power loss.

The package's tests kill an engine process with `SIGKILL` while its worker is mid-turn and start a new process on the same file: the ticket recovers with a recovery note, and every message reaches its Source exactly once (with an idempotent Source, as the Source rules require).

Rules:

- Each transaction is `BEGIN IMMEDIATE … COMMIT`. Transactions on one store run one at a time.
- Several processes may open the same file. The engine lease (see `Store.acquireLease` in the [core reference](core.md#store)) keeps exactly one of them active. A process that lost the lease can't commit.
- Back up the file with SQLite's online backup (`sqlite3 fyllo.db ".backup copy.db"`), not with `cp` while the engine runs.

## `migrations`

The schema as an array of SQL scripts, in order. Exported for tooling that inspects or prepares databases; applications don't need it.
