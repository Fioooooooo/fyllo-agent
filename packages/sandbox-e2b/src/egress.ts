import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { CredentialBinding, CredentialRequest } from '@fyllo-agent/core/spi';
import {
  ALL_TRAFFIC,
  AuthenticationError,
  type ConnectionOpts,
  RateLimitError,
  type Sandbox,
  type SandboxNetworkInfo,
  Secret,
  SecretError,
} from 'e2b';
import { type CleanupStep, setupSignal } from './credential-steps.js';

export type Egress = Pick<SandboxNetworkInfo, 'allowOut' | 'denyOut' | 'dnsServers'> & {
  allowInternetAccess?: boolean;
};

// This backend creates sandboxes without transforms or an upstream proxy. The API hides
// randomized headers and proxy credentials, so we cannot round-trip either from getInfo.
export async function readEgress(
  remote: Sandbox,
  signal: AbortSignal,
): Promise<Egress | undefined> {
  const info = await remote.getInfo({ signal }).catch(() => {
    signal.throwIfAborted();
    throw new Error('Cannot read sandbox egress policy');
  });
  // A successful response with both fields omitted is E2B's unrestricted default.
  const { rules, egressProxy, allowOut, denyOut, dnsServers } = info.network ?? {};
  if (egressProxy || Object.keys(rules ?? {}).length) return;
  return { allowInternetAccess: info.allowInternetAccess, allowOut, denyOut, dnsServers };
}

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

function allowed(host: string, entry: string) {
  return (
    entry === host || entry === '*' || (entry.startsWith('*.') && host.endsWith(entry.slice(1)))
  );
}

export async function prepareHttps(
  remote: Sandbox,
  connection: ConnectionOpts,
  original: Egress | undefined,
  request: Extract<CredentialRequest, { type: 'https' }>,
  signal: AbortSignal,
  steps: CleanupStep[],
): Promise<Extract<CredentialBinding, { type: 'https' }>> {
  const host = destination(request.origin);
  if (!original || !isDeepStrictEqual(original, await readEgress(remote, signal))) {
    throw new Error('Cannot confirm the original sandbox egress configuration');
  }
  const unrestricted =
    original.allowInternetAccess !== false &&
    !original.allowOut?.length &&
    !original.denyOut?.length;
  if (!unrestricted && !original.allowOut?.some((entry) => allowed(host, entry))) {
    throw new Error('Sandbox egress does not allow the HTTPS destination');
  }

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
  steps.push({
    action: 'Restore sandbox egress',
    needsSandbox: true,
    async run(signal) {
      // A full replacement can be applied but not persisted. Repeat it once on the same deadline.
      try {
        await remote.updateNetwork(original, { signal });
      } catch {
        signal.throwIfAborted();
        await remote.updateNetwork(original, { signal });
      }
    },
  });
  // E2B requires a domain in allowOut and a deny-all rule when filtering by domain.
  const network = unrestricted
    ? { ...original, allowOut: [host], denyOut: [ALL_TRAFFIC] }
    : original;
  await remote.updateNetwork({ ...network, rules }, install).catch(() => {
    throw new Error('Cannot install the HTTPS credential rule');
  });
  return { type: 'https', authorization };
}
