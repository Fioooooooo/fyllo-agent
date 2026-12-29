import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { CredentialRequest } from '@fyllo-agent/core/spi';
import { type ConnectionOpts, type Sandbox, Secret } from 'e2b';
import type { CleanupStep } from './credentials.js';

function destination(origin: string) {
  const url = URL.parse(origin);
  if (
    url?.protocol !== 'https:' ||
    url.origin !== origin ||
    url.port ||
    isIP(url.hostname) ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(url.hostname)
  )
    throw new Error('HTTPS credentials require an exact DNS origin on port 443');
  return url.hostname;
}

// The backend creates sandboxes with default egress and owns the full policy.
export function restoreEgress(remote: Sandbox): CleanupStep {
  return {
    action: 'Restore sandbox egress',
    needsSandbox: true,
    async run(signal) {
      // A full replacement can be applied but not persisted. Retry on the same deadline.
      try {
        await remote.updateNetwork({}, { signal });
      } catch {
        signal.throwIfAborted();
        await remote.updateNetwork({}, { signal });
      }
    },
  };
}

export async function prepareHttps(
  remote: Sandbox,
  connection: ConnectionOpts,
  request: Extract<CredentialRequest, { type: 'https' }>,
  deadline: () => AbortSignal,
  steps: CleanupStep[],
) {
  const host = destination(request.origin);
  const { username, password } = request.auth;
  const value = Buffer.from(`${username}:${password}`).toString('base64');
  const name = `fyllo-${randomUUID()}`;
  const signal = deadline();
  // A lost create reply gives us no ID. Destroy by unique name; false means already absent.
  steps.push({
    action: 'Destroy temporary Secret',
    needsSandbox: false,
    run: (signal) => Secret.destroy(name, { ...connection, signal }),
  });
  const secret = await Secret.create(name, value, {
    ...connection,
    randomizedPlaceholder: true,
    signal,
  }).catch((cause) => {
    throw new Error('Cannot create the temporary Secret', { cause });
  });
  if (secret.randomizedPlaceholder !== true || !secret.placeholder)
    throw new Error('E2B did not confirm a randomized placeholder');

  const authorization = `Basic ${Secret.fill(secret)}`;
  const rules = { [host]: [{ transform: { headers: { Authorization: authorization } } }] };
  const install = { signal: deadline() };
  steps.push(restoreEgress(remote));
  await remote.updateNetwork({ rules }, install).catch((cause) => {
    throw new Error('Cannot install the HTTPS credential rule', { cause });
  });
  return { type: 'https', authorization } as const;
}
