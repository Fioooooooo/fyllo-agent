// The Sandbox contract against a real cloud. Skipped unless both variables are set.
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
  // The id of the contract's Ticket.
  const cleanup = () => backend.release({ id: 'contract' } as TicketInfo, 'destroy');
  sandboxBackendContract('e2bSandbox', async () => ({ backend, cleanup }));
  test.skipIf(!url)(
    'HTTPS header matching through the egress proxy',
    async ({ onTestFinished }) => {
      onTestFinished(cleanup);
      const sandbox = await backend.acquire(
        { id: 'contract' } as TicketInfo,
        new AbortController().signal,
      );
      await checkBasic(sandbox, new URL(url).origin, url);
    },
  );
});
