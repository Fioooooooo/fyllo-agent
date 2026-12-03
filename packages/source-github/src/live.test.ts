// A read-only check against the real GitHub API. Opt in:
//   FYLLO_GITHUB_TOKEN=… FYLLO_GITHUB_REPO=owner/repo pnpm vitest run packages/source-github
// It resolves the token's user and maps the repository's issue activity of the last
// FYLLO_GITHUB_DAYS days (default 7). It never writes.
import { type KeyValue, silentLogger, type TriggerInput } from '@fyllo-agent/core';
import { expect, test } from 'vitest';
import { githubSource } from './github-source.js';

const token = process.env.FYLLO_GITHUB_TOKEN;
const repo = process.env.FYLLO_GITHUB_REPO;
const days = Number(process.env.FYLLO_GITHUB_DAYS ?? 7);

if (token && repo) {
  test(`live GitHub: issue activity of ${repo} maps to Triggers`, {
    timeout: 600_000,
  }, async () => {
    const state = new Map<string, unknown>();
    const kv: KeyValue = {
      get: async <T>(k: string) => state.get(k) as T | undefined,
      set: async (k, v) => void state.set(k, v),
      delete: async (k) => void state.delete(k),
    };
    const received: TriggerInput[] = [];
    const source = githubSource({
      id: 'live',
      repos: [repo],
      auth: { token },
      backfillSince: new Date(Date.now() - days * 24 * 3600_000),
      pollIntervalMs: 3_600_000,
    });
    await source.start({
      receive: async (t) => {
        received.push(t);
        return 'accepted';
      },
      state: kv,
      log: silentLogger,
    });
    await source.sync();
    await source.stop();
    for (const t of received) {
      expect(t.id.startsWith('live:')).toBe(true);
      expect(t.threads[0]).toMatch(new RegExp(`^live:${repo}#\\d+$`));
      expect([
        'issue.opened',
        'issue.comment',
        'issue.labeled',
        'issue.unlabeled',
        'issue.closed',
        'issue.reopened',
      ]).toContain(t.kind);
    }
    console.log(
      `live GitHub: ${received.length} Triggers from ${repo} in the last ${days} days:`,
      [...new Set(received.map((t) => t.kind))].map(
        (kind) => `${kind} ${received.filter((t) => t.kind === kind).length}`,
      ),
    );
  });
} else {
  test.skip('live GitHub: set FYLLO_GITHUB_TOKEN and FYLLO_GITHUB_REPO to run', () => {});
}
