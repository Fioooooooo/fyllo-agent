// A `PgPool` on PGlite (Postgres compiled to WASM, in process) for tests. PGlite has one
// connection, so every pool on the same database shares one lock: a checkout holds the whole
// connection until it is released, like a transaction on its own connection would.
import { PGlite } from '@electric-sql/pglite';
import type { PgClient, PgPool } from '../postgres-store.js';

export interface PgliteDatabase {
  /** A new pool on this database, as another process would open one. */
  pool(): PgPool;
  close(): Promise<void>;
}

/** In memory, or in `dataDir` on disk (it survives the process, as a server's data would). */
export async function pgliteDatabase(dataDir?: string): Promise<PgliteDatabase> {
  const db = await PGlite.create(dataDir);
  let tail: Promise<void> = Promise.resolve();

  const checkout = async (): Promise<PgClient> => {
    let release!: () => void;
    const previous = tail;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    let released = false;
    return {
      async query(text, values) {
        if (released) throw new Error('client already released');
        const result =
          values && values.length > 0
            ? await db.query(text, values)
            : await db.exec(text).then((r) => r.at(-1) ?? { rows: [], affectedRows: 0 });
        return {
          rows: result.rows as Record<string, unknown>[],
          rowCount: result.affectedRows ?? result.rows.length,
        };
      },
      release() {
        if (released) return;
        released = true;
        release();
      },
    };
  };

  return {
    pool: () => ({ connect: checkout }),
    close: () => db.close(),
  };
}
