import { silentLogger, type TicketInfo, type ToolContext } from '@fyllo-agent/core';
import type { ReadPage } from '@fyllo-agent/core/spi';

/** The ticket `toolContext` uses unless one is given. */
export const TEST_TICKET: TicketInfo = {
  id: '01TESTTICKET000000000000',
  title: 'Test ticket',
  shortName: 'test-test-ticket-000000',
  playbook: 'test',
  playbookVersion: 1,
  stage: 'start',
  status: 'open',
  data: {},
};

/**
 * A `ToolContext` for calling a tool's `invoke` directly in a test, without the framework:
 * the test ticket, a fresh signal, a silent logger, no secrets (`get` throws), Source reads that
 * find nothing, and redaction that changes nothing. Override any of them.
 */
export function toolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    ticket: TEST_TICKET,
    signal: new AbortController().signal,
    log: silentLogger,
    secrets: {
      async get(name) {
        throw new Error(`secret '${name}' is not configured`);
      },
    },
    sources: {
      async read(resource): Promise<ReadPage> {
        return { resource, error: 'not_found', message: `Nothing at '${resource}'.` };
      },
    },
    redact: (text) => text,
    ...overrides,
  };
}
