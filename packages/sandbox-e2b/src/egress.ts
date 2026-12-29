import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { CredentialBinding, CredentialRequest } from '@fyllo-agent/core/spi';
import {
  AuthenticationError,
  type ConnectionOpts,
  RateLimitError,
  type Sandbox,
  Secret,
  SecretError,
} from 'e2b';
import { type CleanupStep, setupSignal } from './credential-steps.js';

// In e2b 2.68, SecretError carries its HTTP status only as a message prefix.
// A 404 can follow a partial create. Treat it and unknown outcomes as needing cleanup.
function refused(error: unknown) {
  return (
    error instanceof AuthenticationError ||
    error instanceof RateLimitError ||
    (error instanceof SecretError && /^(400|403|409|413):/.test(error.message))
  );
}

function destroySecret(target: string, connection: ConnectionOpts): CleanupStep {
  return {
    action: 'Destroy temporary Secret',
    needsSandbox: false,
    async run(signal) {
      const destroyed = await Secret.destroy(target, { ...connection, signal });
      if (!destroyed) throw new Error('Secret deletion not confirmed');
    },
  };
}

function destination(origin: string) {
  const url = URL.parse(origin);
  if (
    url?.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    isIP(url.hostname) ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(url.hostname)
  )
    throw new Error('HTTPS credentials require an exact DNS origin on port 443');
  return url.hostname;
}

// This backend owns egress and creates sandboxes without network options.
// An empty update clears all rules, including those left behind after a restart.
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
  signal: AbortSignal,
  steps: CleanupStep[],
): Promise<Extract<CredentialBinding, { type: 'https' }>> {
  const host = destination(request.origin);
  const { username, password } = request.auth;
  const value = Buffer.from(`${username}:${password}`).toString('base64');
  const name = `fyllo-${randomUUID()}`;
  const secret = await Secret.create(name, value, {
    ...connection,
    randomizedPlaceholder: true,
    // A retry could turn a lost successful response into a misleading name conflict.
    retries: 0,
    signal: setupSignal(signal),
  }).catch((error) => {
    if (!refused(error)) steps.push(destroySecret(name, connection));
    throw new Error('Cannot create the temporary Secret');
  });
  steps.push(destroySecret(secret.secretId, connection));
  if (secret.randomizedPlaceholder !== true || !secret.placeholder) {
    throw new Error('E2B did not confirm a randomized placeholder');
  }
  const authorization = `Basic ${Secret.fill(secret)}`;
  const rules = { [host]: [{ transform: { headers: { Authorization: authorization } } }] };
  const install = { signal: setupSignal(signal) };
  steps.push(restoreEgress(remote));
  await remote.updateNetwork({ rules }, install).catch(() => {
    throw new Error('Cannot install the HTTPS credential rule');
  });
  return { type: 'https', authorization };
}
