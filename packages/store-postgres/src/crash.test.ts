// M1 "done when" on Postgres: kill the process mid-turn; on restart the ticket recovers with a
// recovery note and nothing is sent twice. Each engine is its own process, killed with SIGKILL.
// The database is the server at FYLLO_PG_URL when set, and always PGlite with its data on disk
// (both processes open the same directory, so the second recovers a database whose owner died).
// The child runs the TypeScript sources through scripts/source-hooks.mjs, without a build.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeDocument, type Ticket } from '@fyllo-agent/core';
import pg from 'pg';
import { afterEach, expect, test } from 'vitest';
import { pgliteDatabase } from './__tests__/pglite-pool.js';
import type { PgPool } from './postgres-store.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const child = fileURLToPath(new URL('./__tests__/crash-child.ts', import.meta.url));

let dir: string | undefined;
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children) c.kill('SIGKILL');
  children.length = 0;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Starts the child; resolves with its stdout once `until` appears in it (or it exits). */
function run(args: string[], until: string): Promise<{ out: string; process: ChildProcess }> {
  const p = spawn(process.execPath, ['--import', './scripts/source-hooks.mjs', child, ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(p);
  let out = '';
  let err = '';
  return new Promise((resolve, reject) => {
    p.stdout?.on('data', (d) => {
      out += d;
      if (out.includes(until)) resolve({ out, process: p });
    });
    p.stderr?.on('data', (d) => {
      err += d;
    });
    p.on('exit', (code, signal) => {
      if (out.includes(until)) resolve({ out, process: p });
      else reject(new Error(`child exited (${code ?? signal}) before ${until}:\n${out}\n${err}`));
    });
  });
}

const exit = (p: ChildProcess) =>
  p.exitCode !== null || p.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => p.once('exit', resolve));

async function rows(pool: PgPool, text: string): Promise<Record<string, unknown>[]> {
  const client = await pool.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    client.release();
  }
}

/** Kills an engine mid-turn, recovers it in a new process, and checks what the database holds. */
async function crashAndRecover(
  database: string,
  schema: string,
  cleanup: (pool: PgPool) => Promise<void>,
) {
  dir = mkdtempSync(join(tmpdir(), 'fyllo-pg-crash-'));
  const outbox = join(dir, 'outbox.jsonl');
  const db = database === 'pglite' ? `pglite:${join(dir, 'data')}` : database;

  const first = await run([db, schema, 'crash', outbox], 'SENT');
  first.process.kill('SIGKILL');
  await exit(first.process);

  const second = await run([db, schema, 'recover', outbox], 'DONE');
  await exit(second.process);

  // Each message id reached the Source exactly once.
  const sent = readFileSync(outbox, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  expect(sent.map((m) => m.text)).toEqual(['hello']);

  // The recovered turn: the assignment card, then the recovery note.
  const inputs = JSON.parse(/^INPUTS (.*)$/m.exec(second.out)?.[1] ?? '[]');
  expect(inputs.map((m: { input?: { kind: string } }) => m.input?.kind ?? 'card')).toEqual([
    'card',
    'recovery',
  ]);
  expect(inputs[1].input.text).toContain('The host restarted during your turn.');
  expect(inputs[1].input.text).toContain('- to cli:main: "hello"');

  const check = async (pool: PgPool) => {
    const tickets = (await rows(pool, `select doc from "${schema}".ticket_doc`)).map(
      (r) => decodeDocument(String(r.doc)) as Ticket,
    );
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(tickets[0]?.assignments.map((a) => a.endReason)).toEqual([
      'host_restart',
      'ticket_ended',
    ]);
    expect(tickets[0]?.messages.map((m) => m.status)).toEqual(['sent']);
    expect(await rows(pool, `select count(*)::int as n from "${schema}".effect`)).toEqual([
      { n: 0 },
    ]);
  };
  if (database === 'pglite') {
    const lite = await pgliteDatabase(join(dir, 'data'));
    try {
      await check(lite.pool());
      await cleanup(lite.pool());
    } finally {
      await lite.close();
    }
  } else {
    const pool = new pg.Pool({ connectionString: database, max: 1 });
    try {
      await check(pool);
      await cleanup(pool);
    } finally {
      await pool.end();
    }
  }
}

test('SIGKILL mid-turn on PGlite: the ticket recovers with a note and each message is sent once', async () => {
  await crashAndRecover('pglite', 'fyllo', async () => {});
}, 60_000);

const url = process.env.FYLLO_PG_URL;
if (url) {
  test('SIGKILL mid-turn on PostgreSQL: the ticket recovers with a note and each message is sent once', async () => {
    const schema = `crash_${process.pid}`;
    await crashAndRecover(url, schema, (pool) =>
      rows(pool, `drop schema "${schema}" cascade`).then(() => undefined),
    );
  }, 60_000);
} else {
  test.skip('SIGKILL mid-turn on PostgreSQL: set FYLLO_PG_URL to run it on a real server', () => {});
}
