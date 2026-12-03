import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type Decision, encodeDocument } from '@fyllo-agent/core';
import { storeContract } from '@fyllo-agent/testing/contract';
import { expect, test } from 'vitest';
import { migrations } from './schema.js';
import { sqliteStore } from './sqlite-store.js';

storeContract('sqliteStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fyllo-sqlite-'));
  const path = join(dir, 'fyllo.db');
  return {
    open: async (options) => sqliteStore({ path, ...options }),
    cleanup: async () => rmSync(dir, { recursive: true, force: true }),
  };
});

test('an older database is upgraded in place and keeps its data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fyllo-sqlite-'));
  const path = join(dir, 'fyllo.db');
  try {
    const raw = new DatabaseSync(path);
    raw.exec(migrations[0] as string);
    raw.exec('pragma user_version = 1');
    const d1: Decision = {
      id: 'd1',
      kind: 'would_accept',
      triggers: [],
      by: 'engine',
      playbook: 'bugfix',
      reason: 'observe',
      at: new Date('2026-12-01T09:00:00.000Z'),
    };
    raw.prepare('insert into decision_doc (id, doc) values (?, ?)').run('d1', encodeDocument(d1));
    raw.close();
    const store = sqliteStore({ path });
    expect(await store.transaction((tx) => tx.decisions.get('d1'))).toEqual(d1);
    expect(
      await store.transaction((tx) =>
        tx.decisions.list({ kinds: ['would_accept'], playbook: 'bugfix' }),
      ),
    ).toEqual([d1]);
    expect(await store.transaction((tx) => tx.dispositions.get('cli:1'))).toBeUndefined();
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('opening applies migrations once; a newer schema is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fyllo-sqlite-'));
  const path = join(dir, 'fyllo.db');
  try {
    await sqliteStore({ path }).close();
    await sqliteStore({ path }).close(); // reopening runs nothing again
    const raw = new DatabaseSync(path);
    expect(raw.prepare('pragma user_version').get()).toEqual({ user_version: migrations.length });
    expect(raw.prepare('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' });
    raw.exec(`pragma user_version = ${migrations.length + 1}`);
    raw.close();
    expect(() => sqliteStore({ path })).toThrow('is newer than this');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
