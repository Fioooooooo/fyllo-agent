// The Sandbox contract against a real cloud. Skipped unless both variables are set.
import { randomUUID } from 'node:crypto';
import type { TicketInfo } from '@fyllo-agent/core';
import { sandboxBackendContract } from '@fyllo-agent/testing/contract';
import { assert, describe, expect, test, vi } from 'vitest';
import { e2bSandbox } from '../src/index.js';

const {
  FYLLO_LIVE_E2B_API_KEY: apiKey = '',
  FYLLO_LIVE_E2B_TEMPLATE: template = '',
  FYLLO_LIVE_E2B_DOMAIN: domain,
  FYLLO_LIVE_E2B_BASIC_URL: url = '',
} = process.env;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

describe.skipIf(!apiKey || !template)('live', () => {
  // One backend for all tests, as an engine has: it knows its sandboxes when the list is stale.
  const backend = e2bSandbox({
    apiKey,
    template,
    domain,
    credentials: ['https', 'ssh'],
  });
  // Keep recovery and deletion scoped to this run, even on a shared cloud account.
  const ticket = { id: `contract-${randomUUID()}` } as TicketInfo;
  const cleanup = () => backend.release(ticket, 'destroy');
  sandboxBackendContract('e2bSandbox', async () => ({
    backend: {
      acquire: (_, signal) => backend.acquire(ticket, signal),
      release: (_, mode) => backend.release(ticket, mode),
    },
    cleanup,
  }));
  test.skipIf(!url)(
    'HTTPS header matching leaves a second host reachable',
    async ({ onTestFinished }) => {
      onTestFinished(cleanup);
      const signal = new AbortController().signal;
      const sandbox = await backend.acquire(ticket, signal);
      const { origin, hostname } = new URL(url);
      const other = hostname === 'example.com' ? 'https://example.org/' : 'https://example.com/';
      assert(sandbox.withCredentials);
      const result = await sandbox.withCredentials(
        {
          type: 'https',
          origin,
          auth: { type: 'basic', username: 'alice', password: 'test-password' },
        },
        { signal },
        async ({ authorization }) => {
          const codes = [];
          for (const [target, ...headers] of [
            [url],
            [url, authorization],
            [url, authorization, authorization],
            [url, `${authorization}-wrong`],
            [other],
          ] as const) {
            const args = headers.flatMap((_, i) => ['-H', `"Authorization: $H${i}"`]);
            const env = Object.fromEntries(headers.map((header, i) => [`H${i}`, header]));
            const command = `curl -qs -o /dev/null -w '%{http_code}' ${args.join(' ')} -- "$1"`;
            const response = await sandbox.exec(['sh', '-c', command, 'sh', target], {
              signal,
              env,
              timeoutMs: 15_000,
            });
            codes.push(response.output);
          }
          return codes;
        },
      );
      expect(result).toEqual({
        operation: { status: 'returned', value: ['401', '200', '401', '401', '200'] },
        cleanup: { status: 'completed' },
      });
    },
  );
});
