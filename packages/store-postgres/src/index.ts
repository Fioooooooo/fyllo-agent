// Public API of @fyllo-agent/store-postgres. See docs/usage/reference/store-postgres.md.

export type { PgClient, PgPool, PostgresStoreOptions } from './postgres-store.js';
export { postgresStore } from './postgres-store.js';
export { migrations } from './schema.js';
