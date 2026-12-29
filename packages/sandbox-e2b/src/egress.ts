import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { CredentialBinding, CredentialRequest } from '@fyllo-agent/core/spi';
import {
  ALL_TRAFFIC,
  type ConnectionOpts,
  type Sandbox,
  type SandboxNetworkInfo,
  Secret,
} from 'e2b';
import type { CleanupStep } from './credentials.js';

export type Egress = Pick<SandboxNetworkInfo, 'allowOut' | 'denyOut' | 'dnsServers'> & {
  allowInternetAccess?: boolean;
};

// This backend creates sandboxes without transforms or an upstream proxy. The API hides
// randomized headers and proxy credentials, so we cannot round-trip either from getInfo.
export async function readEgress(
  remote: Sandbox,
  signal: AbortSignal,
): Promise<Egress | undefined> {
  const info = await remote.getInfo({ signal }).catch(() => undefined);
  if (!info || (!info.network && info.allowInternetAccess === undefined)) return;
  const { rules, egressProxy, allowOut, denyOut, dnsServers } = info.network ?? {};
  if (egressProxy || Object.keys(rules ?? {}).length) return;
  return { allowInternetAccess: info.allowInternetAccess, allowOut, denyOut, dnsServers };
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

  signal.throwIfAborted();
  const { username, password } = request.auth;
  const value = Buffer.from(`${username}:${password}`).toString('base64');
  const name = `fyllo-${randomUUID()}`;
  // destroy accepts a name as well as an id, including when create lost its response.
  let target = name;
  steps.push({
    action: 'Destroy temporary Secret',
    async run(signal) {
      const destroyed = await Secret.destroy(target, { ...connection, signal });
      if (!destroyed) throw new Error('Secret deletion not confirmed');
    },
  });
  const secret = await Secret.create(name, value, {
    ...connection,
    randomizedPlaceholder: true,
    signal,
  }).catch(() => {
    throw new Error('Cannot create the temporary Secret');
  });
  target = secret.secretId;
  if (secret.randomizedPlaceholder !== true || !secret.placeholder) {
    throw new Error('E2B did not confirm a randomized placeholder');
  }
  signal.throwIfAborted();
  const authorization = `Basic ${Secret.fill(secret)}`;
  const rules = { [host]: [{ transform: { headers: { Authorization: authorization } } }] };
  steps.push({
    action: 'Restore sandbox egress',
    run: (signal) => remote.updateNetwork(original, { signal }),
  });
  // E2B requires a domain in allowOut and a deny-all rule when filtering by domain.
  const network = unrestricted
    ? { ...original, allowOut: [host], denyOut: [ALL_TRAFFIC] }
    : original;
  await remote.updateNetwork({ ...network, rules }, { signal }).catch(() => {
    throw new Error('Cannot install the HTTPS credential rule');
  });
  return { type: 'https', authorization };
}
