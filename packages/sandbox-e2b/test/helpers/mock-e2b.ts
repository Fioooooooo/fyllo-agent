import { randomUUID } from 'node:crypto';
import { Secret } from 'e2b';
import { afterEach, beforeEach, vi } from 'vitest';
import { removeSandboxes } from './fake-sandbox.js';

vi.mock('e2b', async (importOriginal) => ({
  ...(await importOriginal<typeof import('e2b')>()),
  Sandbox: (await import('./fake-sandbox.js')).FakeSandbox,
}));

// Keep Secret.fill from the SDK. No secret or command leaves the host.
export function secretInfo(name: string) {
  return {
    name,
    secretId: `sec_${randomUUID()}`,
    randomizedPlaceholder: true,
    placeholder: `\${e2b.secrets.v2.${randomUUID()}}`,
    version: 1,
    metadata: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

beforeEach(() => {
  vi.spyOn(Secret, 'create').mockImplementation(async (name) => secretInfo(name));
  vi.spyOn(Secret, 'destroy').mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  removeSandboxes();
});
