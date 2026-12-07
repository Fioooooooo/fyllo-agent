// A small GitHub REST client on `fetch` and `node:crypto`: auth (token or GitHub App), one
// request at a time, a pause between writes, pagination by `link`, ETags, and errors that say
// whether to retry (design 06, "The GitHub Source").
import { createSign } from 'node:crypto';

export const API_VERSION = '2026-03-10';

export type GitHubAuth =
  /** A fine-grained personal access token, or a bot account's token. */
  | { token: string }
  /** A GitHub App installation. `clientId` is recommended for the JWT; `appId` also works. */
  | {
      app: {
        clientId?: string;
        appId?: string | number;
        /** The App's private key, PEM. */
        privateKey: string;
        installationId: number;
      };
    };

export interface GitHubClientOptions {
  auth: GitHubAuth;
  baseUrl: string;
  fetch: typeof fetch;
  clock: () => Date;
  /** Minimum time between two writes (POST, PATCH, …). GitHub advises 1 s. */
  writeIntervalMs: number;
}

/** A failed request. `retry` says whether trying again later can succeed. */
export class GitHubError extends Error {
  readonly status: number;
  readonly retry: boolean;
  /** Set for rate limits: how long to wait before the next request. */
  readonly waitMs?: number;
  override readonly name = 'GitHubError';

  constructor(message: string, status: number, retry: boolean, waitMs?: number) {
    super(message);
    this.status = status;
    this.retry = retry;
    if (waitMs !== undefined) this.waitMs = waitMs;
  }

  /** The resource is gone for good (`404`, `410`). */
  get gone(): boolean {
    return this.status === 404 || this.status === 410;
  }
}

export interface GitHubResponse<T> {
  status: number;
  /** `undefined` for `304 Not Modified`. */
  data: T | undefined;
  etag?: string;
  /** The `link` header's `rel="next"` URL. */
  next?: string;
}

type Query = Record<string, string | number | undefined>;

export interface GitHubClient {
  request<T>(
    method: string,
    path: string,
    options?: { query?: Query; body?: unknown; etag?: string; jwt?: boolean; signal?: AbortSignal },
  ): Promise<GitHubResponse<T>>;
  /** Every page of a list, following `link: rel="next"`. */
  paginate<T>(path: string, query?: Query): Promise<T[]>;
  /** The token requests use now: the configured one, or a fresh installation token. */
  token(): Promise<string>;
}

export function createClient(options: GitHubClientOptions): GitHubClient {
  const { baseUrl, clock } = options;
  const http = options.fetch;
  let tail: Promise<unknown> = Promise.resolve();
  let lastWriteAt = 0;
  let installation: { token: string; expiresAt: number } | undefined;

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = tail.then(fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function jwt(): string {
    if (!('app' in options.auth)) throw new Error('not a GitHub App');
    const { app } = options.auth;
    const iss = app.clientId ?? (app.appId === undefined ? undefined : String(app.appId));
    if (!iss) throw new GitHubError('GitHub App auth needs clientId or appId', 0, false);
    const now = Math.floor(clock().getTime() / 1000);
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: now - 60, exp: now + 540, iss })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(app.privateKey, 'base64url');
    return `${unsigned}.${signature}`;
  }

  async function authorization(useJwt: boolean): Promise<string> {
    if ('token' in options.auth) return `Bearer ${options.auth.token}`;
    if (useJwt) return `Bearer ${jwt()}`;
    const now = clock().getTime();
    if (!installation || installation.expiresAt - 5 * 60_000 <= now) {
      const id = options.auth.app.installationId;
      const res = await send<{ token: string; expires_at: string }>(
        'POST',
        url(`/app/installations/${id}/access_tokens`),
        { jwt: true },
      );
      if (!res.data)
        throw new GitHubError('no installation token in the response', res.status, true);
      installation = { token: res.data.token, expiresAt: Date.parse(res.data.expires_at) };
    }
    return `Bearer ${installation.token}`;
  }

  function url(path: string, query: Query = {}): string {
    const u = new URL(path.startsWith('http') ? path : `${baseUrl.replace(/\/$/, '')}${path}`);
    for (const [k, v] of Object.entries(query))
      if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async function send<T>(
    method: string,
    target: string,
    opts: { body?: unknown; etag?: string; jwt?: boolean; signal?: AbortSignal } = {},
  ): Promise<GitHubResponse<T>> {
    opts.signal?.throwIfAborted();
    if (method !== 'GET') {
      const wait = lastWriteAt + options.writeIntervalMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastWriteAt = Date.now();
    }
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': API_VERSION,
      'user-agent': 'fyllo-agent',
      authorization: await authorization(opts.jwt === true),
    };
    if (opts.etag) headers['if-none-match'] = opts.etag;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await http(target, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      throw new GitHubError(`network error: ${String(error)}`, 0, true);
    }
    if (res.status === 401 && installation && !opts.jwt) installation = undefined; // refresh next time
    if (res.status === 304) {
      return withMeta<T>(res, { status: 304, data: undefined });
    }
    const text = await res.text();
    if (!res.ok) throw errorOf(res, text, clock());
    const data = (text ? JSON.parse(text) : undefined) as T | undefined;
    return withMeta(res, { status: res.status, data });
  }

  return {
    request(method, path, opts = {}) {
      return serial(() => send(method, url(path, opts.query), opts));
    },
    async token() {
      const header = await serial(() => authorization(false));
      return header.slice('Bearer '.length);
    },
    async paginate<T>(path: string, query: Query = {}) {
      const items: T[] = [];
      let next: string | undefined = url(path, { per_page: 100, ...query });
      while (next) {
        const target: string = next;
        const res: GitHubResponse<T[]> = await serial(() => send<T[]>('GET', target));
        items.push(...(res.data ?? []));
        next = res.next;
      }
      return items;
    },
  };
}

function withMeta<T>(res: Response, out: GitHubResponse<T>): GitHubResponse<T> {
  const etag = res.headers.get('etag');
  if (etag) out.etag = etag;
  const next = nextLink(res.headers.get('link'));
  if (next) out.next = next;
  return out;
}

/** The `rel="next"` URL of a `link` header. */
export function nextLink(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim());
    if (m?.[2]?.split(/\s+/).includes('next')) return m[1];
  }
  return undefined;
}

/**
 * Classifies a failed response. Rate limits (`429`, or a `403` with `x-ratelimit-remaining: 0`,
 * `retry-after` or a rate-limit message) retry after `retry-after`, else at the reset time,
 * else after a minute. `5xx` retries. Everything else is permanent.
 */
export function errorOf(res: Response, text: string, now: Date): GitHubError {
  let message = text.slice(0, 300);
  try {
    const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown };
    if (typeof parsed.message === 'string') message = parsed.message;
    // Validation errors (422) say what is wrong in `errors`: "No commits between main and x".
    if (Array.isArray(parsed.errors)) {
      const details = parsed.errors
        .map((e) =>
          typeof e === 'string'
            ? e
            : typeof e?.message === 'string'
              ? e.message
              : [e?.resource, e?.field, e?.code].filter((x) => typeof x === 'string').join(' '),
        )
        .filter((d) => d !== '');
      if (details.length > 0) message = `${message}: ${details.join('; ')}`;
    }
  } catch {
    // not JSON; keep the text
  }
  const status = res.status;
  const retryAfter = res.headers.get('retry-after');
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = res.headers.get('x-ratelimit-reset');
  const rateLimited =
    status === 429 ||
    (status === 403 && (remaining === '0' || retryAfter !== null || /rate limit/i.test(message)));
  const what = `GitHub ${status}: ${message}`;
  if (rateLimited) {
    let waitMs = 60_000;
    if (retryAfter !== null && Number.isFinite(Number(retryAfter))) {
      waitMs = Number(retryAfter) * 1000;
    } else if (remaining === '0' && reset !== null && Number.isFinite(Number(reset))) {
      waitMs = Math.max(1000, Number(reset) * 1000 - now.getTime());
    }
    return new GitHubError(what, status, true, waitMs);
  }
  return new GitHubError(what, status, status >= 500);
}
