// The Sandbox contract against a real cloud. Skipped unless both variables are set.
import { randomUUID } from 'node:crypto';
import type { TicketInfo } from '@fyllo-agent/core';
import { sandboxBackendContract } from '@fyllo-agent/testing/contract';
import { describe, test, vi } from 'vitest';
import { e2bSandbox } from '../src/index.js';
import { checkBasic } from './helpers/basic.js';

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
    credentials: { https: 'egress', ssh: 'temporaryFile' },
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
      const sandbox = await backend.acquire(ticket, new AbortController().signal);
      const { origin, hostname } = new URL(url);
      const other = hostname === 'example.com' ? 'https://example.org/' : 'https://example.com/';
      await checkBasic(sandbox, origin, url, other);
    },
  );
});
