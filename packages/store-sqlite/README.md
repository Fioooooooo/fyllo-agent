# @fyllo-agent/store-sqlite

A `Store` on Node.js's built-in `node:sqlite`, for an application that runs on one machine.

## Rules

- No third-party dependencies. Requires Node.js 22.19 or later.
- The engine and any standby share one database file, so they must run on the same machine.
- It must pass the store contract tests from `@fyllo-agent/testing/contract`.

## Design

- `content/docs/design/02-spi.md`: the `Store` interface (`packages/core/src/spi/store.ts`) and the lease.

## Source layout

```
src/
  sqlite-store.ts  sqliteStore(): repositories, transactions, lease
  schema.ts        the database schema and its migrations
  index.ts         the public API
```

## Docs

API reference: [content/docs/usage/reference/store-sqlite.md](../../content/docs/usage/reference/store-sqlite.md).
