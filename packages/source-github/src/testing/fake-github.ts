// An in-memory GitHub REST API for tests: the endpoints `githubSource` uses, served through a
// `fetch` function. Pagination (`link`), ETags, auth and injected failures behave like GitHub's.
import { createVerify, type KeyObject } from 'node:crypto';
import type { GhComment, GhIssue, GhIssueEvent, GhPull, GhUser } from '../types.js';

export interface FakeGitHubOptions {
  /** Tokens the fake accepts. Default `['test-token']`. */
  tokens?: string[];
  /** The login behind each token. Default: `fyllo-bot` (a `User`). */
  tokenUser?: string;
  /** A GitHub App the fake knows: JWTs must verify with `publicKey` and carry `iss`. */
  app?: { slug: string; iss: string; publicKey: string | KeyObject; installationId: number };
  /** The fake's clock: `created_at`, `updated_at` and token expiry. Default: the system clock. */
  clock?: () => Date;
  /** Page size cap, like GitHub's 100. Tests use small values to exercise pagination. */
  maxPerPage?: number;
  /**
   * Checks a new pull request's branches, as GitHub does against the repository: return
   * GitHub's message (`No commits between main and fyllo/x`, `head ... does not exist`) to refuse
   * it with a `422`. Default: every head is accepted.
   */
  checkPull?(repo: string, head: string, base: string): string | undefined;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

/** A failure to answer the next request that matches `method` and `path` (a RegExp or string). */
export interface FakeFailure {
  method?: string;
  path?: RegExp | string;
  status: number;
  headers?: Record<string, string>;
  message?: string;
  /** How many matching requests fail. Default 1. */
  times?: number;
}

export interface FakeGitHub {
  /** Pass as `githubSource({ fetch })`. */
  fetch: typeof fetch;
  readonly baseUrl: string;
  /** Every request served, in order. */
  readonly requests: FakeRequest[];
  user(login: string, type?: 'User' | 'Bot'): GhUser;
  openIssue(
    repo: string,
    issue: {
      title: string;
      body?: string;
      author?: string;
      labels?: string[];
      pullRequest?: boolean;
    },
  ): number;
  comment(repo: string, number: number, author: string, body: string): number;
  label(repo: string, number: number, label: string, actor?: string): void;
  unlabel(repo: string, number: number, label: string, actor?: string): void;
  close(repo: string, number: number, actor?: string): void;
  reopen(repo: string, number: number, actor?: string): void;
  /** Edits an issue's title or body (bumps `updated_at`; GitHub records no event for it). */
  editIssue(repo: string, number: number, change: { title?: string; body?: string }): void;
  /** Assigns the issue to `login`. */
  assign(repo: string, number: number, login: string): void;
  /** Edits a comment's body (bumps `updated_at` of the comment and the issue). */
  editComment(repo: string, id: number, body: string): void;
  issue(repo: string, number: number): GhIssue | undefined;
  /** A pull request, as the API shows it. */
  pull(repo: string, number: number): GhPull | undefined;
  /** Opens a pull request as `author` (a person, not through the API): its number. */
  openPull(
    repo: string,
    pull: { title: string; head: string; base: string; author?: string; body?: string },
  ): number;
  comments(repo: string, number: number): GhComment[];
  /** Make matching requests fail. */
  fail(failure: FakeFailure): void;
}

interface RepoData {
  issues: Map<number, GhIssue>;
  pulls: Map<number, { head: string; base: string; draft: boolean }>;
  comments: Map<number, GhComment & { repo: string; number: number }>;
  events: (GhIssueEvent & { number: number })[];
  next: number;
}

export function fakeGitHub(options: FakeGitHubOptions = {}): FakeGitHub {
  const baseUrl = 'https://api.github.test';
  const clock = options.clock ?? (() => new Date());
  const tokens = new Set(options.tokens ?? ['test-token']);
  const maxPerPage = options.maxPerPage ?? 100;
  const users = new Map<string, GhUser>();
  const repos = new Map<string, RepoData>();
  const requests: FakeRequest[] = [];
  const failures: FakeFailure[] = [];
  const installationTokens = new Map<string, number>(); // token → expiry ms
  let ids = 1000;
  let tokenCount = 0;

  const iso = () =>
    clock()
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');

  function user(login: string, type: 'User' | 'Bot' = 'User'): GhUser {
    let u = users.get(login.toLowerCase());
    if (!u) {
      u = { id: ++ids, login, type };
      users.set(login.toLowerCase(), u);
    }
    return u;
  }
  const tokenUser = user(options.tokenUser ?? 'fyllo-bot');
  if (options.app) user(`${options.app.slug}[bot]`, 'Bot');

  function repo(name: string): RepoData {
    let r = repos.get(name);
    if (!r) {
      r = { issues: new Map(), pulls: new Map(), comments: new Map(), events: [], next: 1 };
      repos.set(name, r);
    }
    return r;
  }

  function mustIssue(name: string, number: number): GhIssue {
    const issue = repo(name).issues.get(number);
    if (!issue) throw new Error(`fake: no issue ${name}#${number}`);
    return issue;
  }

  function touch(issue: GhIssue): void {
    issue.updated_at = iso();
  }

  function addEvent(name: string, number: number, event: string, actor: string, extra = {}): void {
    const issue = mustIssue(name, number);
    repo(name).events.push({
      id: ++ids,
      number,
      event,
      actor: user(actor),
      created_at: iso(),
      ...extra,
    });
    touch(issue);
  }

  const fake: FakeGitHub = {
    baseUrl,
    requests,
    user,

    openIssue(name, i) {
      const r = repo(name);
      const number = r.next++;
      const issue: GhIssue = {
        id: ++ids,
        number,
        title: i.title,
        body: i.body ?? null,
        user: user(i.author ?? 'qa1'),
        labels: (i.labels ?? []).map((n) => ({ name: n })),
        state: 'open',
        state_reason: null,
        comments: 0,
        assignees: [],
        html_url: `https://github.test/${name}/${i.pullRequest ? 'pull' : 'issues'}/${number}`,
        created_at: iso(),
        updated_at: iso(),
      };
      if (i.pullRequest) issue.pull_request = { url: `${baseUrl}/repos/${name}/pulls/${number}` };
      r.issues.set(number, issue);
      // GitHub records a `labeled` event for every label set when the issue is created, from the
      // web form and from the API alike (checked 2026-12-03).
      for (const label of i.labels ?? []) {
        addEvent(name, number, 'labeled', i.author ?? 'qa1', { label: { name: label } });
      }
      return number;
    },

    comment(name, number, author, body) {
      const issue = mustIssue(name, number);
      const id = ++ids;
      repo(name).comments.set(id, {
        id,
        repo: name,
        number,
        body,
        user: user(author),
        html_url: `${issue.html_url}#issuecomment-${id}`,
        issue_url: `${baseUrl}/repos/${name}/issues/${number}`,
        created_at: iso(),
        updated_at: iso(),
      });
      issue.comments = (issue.comments ?? 0) + 1;
      touch(issue);
      return id;
    },

    editIssue(name, number, change) {
      const issue = mustIssue(name, number);
      if (change.title !== undefined) issue.title = change.title;
      if (change.body !== undefined) issue.body = change.body;
      touch(issue);
    },

    assign(name, number, login) {
      const issue = mustIssue(name, number);
      issue.assignees = [...(issue.assignees ?? []), user(login)];
      addEvent(name, number, 'assigned', login);
    },

    label(name, number, label, actor = 'qa1') {
      const issue = mustIssue(name, number);
      if (!issue.labels.some((l) => typeof l !== 'string' && l.name === label)) {
        issue.labels.push({ name: label });
      }
      addEvent(name, number, 'labeled', actor, { label: { name: label } });
    },

    unlabel(name, number, label, actor = 'qa1') {
      const issue = mustIssue(name, number);
      issue.labels = issue.labels.filter((l) => typeof l === 'string' || l.name !== label);
      addEvent(name, number, 'unlabeled', actor, { label: { name: label } });
    },

    close(name, number, actor = 'qa1') {
      const issue = mustIssue(name, number);
      issue.state = 'closed';
      issue.state_reason = 'completed';
      addEvent(name, number, 'closed', actor, { state_reason: 'completed' });
    },

    reopen(name, number, actor = 'qa1') {
      const issue = mustIssue(name, number);
      issue.state = 'open';
      issue.state_reason = 'reopened';
      addEvent(name, number, 'reopened', actor);
    },

    editComment(name, id, body) {
      const c = repo(name).comments.get(id);
      if (!c) throw new Error(`fake: no comment ${id}`);
      c.body = body;
      c.updated_at = iso();
      touch(mustIssue(name, c.number));
    },

    issue: (name, number) => repo(name).issues.get(number),
    pull: (name, number) => pullOf(name, number),
    openPull(name, p) {
      const number = fake.openIssue(name, {
        title: p.title,
        ...(p.body !== undefined ? { body: p.body } : {}),
        author: p.author ?? 'dev1',
        pullRequest: true,
      });
      repo(name).pulls.set(number, { head: p.head, base: p.base, draft: false });
      return number;
    },
    comments: (name, number) =>
      [...repo(name).comments.values()].filter((c) => c.number === number).map(strip),

    fail(failure) {
      failures.push({ times: 1, ...failure });
    },

    async fetch(input, init) {
      const u = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url,
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const query = Object.fromEntries(u.searchParams);
      requests.push({ method, path: u.pathname, query, ...(body !== undefined ? { body } : {}) });

      const failure = failures.find(
        (f) =>
          (!f.method || f.method === method) &&
          (!f.path ||
            (typeof f.path === 'string' ? f.path === u.pathname : f.path.test(u.pathname))),
      );
      if (failure) {
        failure.times = (failure.times ?? 1) - 1;
        if (failure.times <= 0) failures.splice(failures.indexOf(failure), 1);
        return json(
          failure.status,
          { message: failure.message ?? 'injected failure' },
          failure.headers,
        );
      }
      if (headers.get('user-agent') === null) return json(403, { message: 'User-Agent required' });

      const auth = headers.get('authorization') ?? '';
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const path = u.pathname;

      // ── App endpoints (JWT) ──
      if (path === '/app' || path.startsWith('/app/')) {
        if (!options.app || !verifyJwt(bearer, options.app, clock())) {
          return json(401, { message: 'A JSON web token could not be decoded' });
        }
        if (method === 'GET' && path === '/app') {
          return json(200, { id: 1, slug: options.app.slug, client_id: options.app.iss });
        }
        const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
        if (method === 'POST' && m && Number(m[1]) === options.app.installationId) {
          const token = `ghs_fake_${++tokenCount}`;
          const expiresAt = clock().getTime() + 3600_000;
          installationTokens.set(token, expiresAt);
          return json(201, { token, expires_at: new Date(expiresAt).toISOString() });
        }
        return json(404, { message: 'Not Found' });
      }

      const installationExpiry = installationTokens.get(bearer);
      const authorized =
        tokens.has(bearer) ||
        (installationExpiry !== undefined && installationExpiry > clock().getTime());
      if (!authorized) return json(401, { message: 'Bad credentials' });

      if (method === 'GET' && path === '/user') {
        if (!tokens.has(bearer))
          return json(403, { message: 'Resource not accessible by integration' });
        return json(200, tokenUser);
      }
      let m = /^\/users\/([^/]+)$/.exec(path);
      if (method === 'GET' && m) {
        const found = users.get(decodeURIComponent(m[1] as string).toLowerCase());
        return found ? json(200, found) : json(404, { message: 'Not Found' });
      }

      m = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(path);
      if (method === 'GET' && m) {
        const r = repos.get(m[1] as string);
        let list = r ? [...r.issues.values()] : [];
        const state = query.state ?? 'open';
        if (state !== 'all') list = list.filter((i) => i.state === state);
        if (query.since) list = list.filter((i) => i.updated_at >= (query.since as string));
        const key = query.sort === 'updated' ? 'updated_at' : 'created_at';
        list.sort((a, b) => cmp(a[key], b[key]) || a.number - b.number);
        if ((query.direction ?? 'desc') === 'desc') list.reverse();
        return page(u, list, headers);
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(path);
      if (method === 'GET' && m) {
        const c = repos.get(m[1] as string)?.comments.get(Number(m[2]));
        return c ? json(200, strip(c)) : json(404, { message: 'Not Found' });
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(path);
      if (method === 'GET' && m) {
        const issue = repos.get(m[1] as string)?.issues.get(Number(m[2]));
        return issue ? json(200, issue) : json(404, { message: 'Not Found' });
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(path);
      if (m) {
        const name = m[1] as string;
        const number = Number(m[2]);
        const issue = repos.get(name)?.issues.get(number);
        if (!issue) return json(404, { message: 'Not Found' });
        if (method === 'GET') {
          let list = fake.comments(name, number).sort((a, b) => a.id - b.id);
          if (query.since) list = list.filter((c) => c.updated_at >= (query.since as string));
          return page(u, list, headers);
        }
        if (method === 'POST') {
          if (typeof body?.body !== 'string') return json(422, { message: 'Validation Failed' });
          const login =
            installationExpiry !== undefined && options.app
              ? `${options.app.slug}[bot]`
              : tokenUser.login;
          const id = fake.comment(name, number, login, body.body);
          return json(201, strip(repo(name).comments.get(id) as GhComment & { repo: string }));
        }
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/events$/.exec(path);
      if (method === 'GET' && m) {
        const name = m[1] as string;
        const number = Number(m[2]);
        if (!repos.get(name)?.issues.get(number)) return json(404, { message: 'Not Found' });
        const list = repo(name)
          .events.filter((e) => e.number === number)
          .map(({ number: _, ...e }) => e);
        return page(u, list, headers);
      }
      if (method === 'GET' && path === '/search/issues') {
        const items = search(query.q ?? '');
        const perPage = Math.min(100, Number(query.per_page ?? 30));
        return json(200, {
          total_count: items.length,
          incomplete_results: false,
          items: items.slice(0, perPage),
        });
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(path);
      if (m) {
        const name = m[1] as string;
        const r = repo(name);
        if (method === 'GET') {
          const state = query.state ?? 'open';
          let list = [...r.pulls.keys()].map((n) => pullOf(name, n) as GhPull);
          if (state !== 'all') list = list.filter((p) => p.state === state);
          if (query.head) list = list.filter((p) => p.head.label === query.head);
          if (query.base) list = list.filter((p) => p.base.ref === query.base);
          return page(u, list, headers);
        }
        if (method === 'POST') {
          const b = (body ?? {}) as Record<string, unknown>;
          const invalid = (message: string) =>
            json(422, {
              message: 'Validation Failed',
              errors: [{ resource: 'PullRequest', code: 'custom', message }],
            });
          if (typeof b.title !== 'string' || b.title === '') return invalid('title is missing');
          if (typeof b.head !== 'string' || typeof b.base !== 'string') {
            return invalid('head and base are required');
          }
          const head = b.head.includes(':') ? (b.head.split(':')[1] as string) : b.head;
          const owner = name.split('/')[0];
          for (const n of r.pulls.keys()) {
            const p = pullOf(name, n) as GhPull;
            if (p.state === 'open' && p.head.ref === head && p.base.ref === b.base) {
              return invalid(`A pull request already exists for ${owner}:${head}.`);
            }
          }
          const refused = options.checkPull?.(name, head, b.base);
          if (refused) return invalid(refused);
          const login =
            installationExpiry !== undefined && options.app
              ? `${options.app.slug}[bot]`
              : tokenUser.login;
          const number = fake.openIssue(name, {
            title: b.title,
            ...(typeof b.body === 'string' ? { body: b.body } : {}),
            author: login,
            pullRequest: true,
          });
          r.pulls.set(number, { head, base: b.base, draft: b.draft === true });
          return json(201, pullOf(name, number));
        }
      }
      m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(path);
      if (m) {
        const name = m[1] as string;
        const number = Number(m[2]);
        const found = pullOf(name, number);
        if (!found) return json(404, { message: 'Not Found' });
        if (method === 'GET') return json(200, found);
        if (method === 'PATCH') {
          const b = (body ?? {}) as Record<string, unknown>;
          const issue = mustIssue(name, number);
          if (typeof b.title === 'string') issue.title = b.title;
          if (typeof b.body === 'string') issue.body = b.body;
          if (b.state === 'closed' || b.state === 'open') issue.state = b.state;
          if (typeof b.base === 'string') {
            (repo(name).pulls.get(number) as { base: string }).base = b.base;
          }
          touch(issue);
          return json(200, pullOf(name, number));
        }
      }
      return json(404, { message: `fake: no route for ${method} ${path}` });
    },
  };

  function pullOf(name: string, number: number): GhPull | undefined {
    const issue = repos.get(name)?.issues.get(number);
    const p = repos.get(name)?.pulls.get(number);
    if (!issue || !p) return undefined;
    const owner = name.split('/')[0];
    return {
      number,
      title: issue.title,
      body: issue.body ?? null,
      state: issue.state,
      draft: p.draft,
      merged: false,
      html_url: issue.html_url,
      user: issue.user,
      head: { ref: p.head, label: `${owner}:${p.head}`, repo: { full_name: name } },
      base: { ref: p.base, repo: { full_name: name } },
      created_at: issue.created_at,
      updated_at: issue.updated_at,
    };
  }

  /** `GET /search/issues`: `repo:`, `is:`, `state:` qualifiers; other words must all appear. */
  function search(q: string): (GhIssue & { repository_url: string })[] {
    const words = q.split(/\s+/).filter(Boolean);
    const wanted = words.filter((w) => w.startsWith('repo:')).map((w) => w.slice(5).toLowerCase());
    const is = new Set(words.filter((w) => w.startsWith('is:')).map((w) => w.slice(3)));
    const state = words.find((w) => w.startsWith('state:'))?.slice(6);
    const text = words.filter((w) => !/^[a-z]+:/.test(w)).map((w) => w.toLowerCase());
    const out: (GhIssue & { repository_url: string })[] = [];
    for (const [name, r] of repos) {
      if (wanted.length > 0 && !wanted.includes(name.toLowerCase())) continue;
      for (const issue of r.issues.values()) {
        const pr = issue.pull_request !== undefined;
        if (is.has('issue') && pr) continue;
        if ((is.has('pr') || is.has('pull-request')) && !pr) continue;
        const s = state ?? (is.has('open') ? 'open' : is.has('closed') ? 'closed' : undefined);
        if (s && issue.state !== s) continue;
        const hay = `${issue.title}\n${issue.body ?? ''}`.toLowerCase();
        if (!text.every((w) => hay.includes(w))) continue;
        out.push({ ...issue, repository_url: `${baseUrl}/repos/${name}` });
      }
    }
    return out.sort((a, b) => b.number - a.number);
  }

  function page<T>(u: URL, list: T[], headers: Headers): Response {
    const perPage = Math.min(maxPerPage, Number(u.searchParams.get('per_page') ?? 30));
    const pageNo = Number(u.searchParams.get('page') ?? 1);
    const items = list.slice((pageNo - 1) * perPage, pageNo * perPage);
    const extra: Record<string, string> = {};
    if (pageNo * perPage < list.length) {
      const next = new URL(u);
      next.searchParams.set('page', String(pageNo + 1));
      extra.link = `<${next}>; rel="next"`;
    }
    const text = JSON.stringify(items);
    const etag = `"${hash(`${u}\u0000${text}`)}"`;
    if (headers.get('if-none-match') === etag)
      return new Response(null, { status: 304, headers: { etag } });
    return new Response(text, {
      status: 200,
      headers: { 'content-type': 'application/json', etag, ...extra },
    });
  }

  return fake;
}

function strip<T extends { repo?: string; number?: number }>(c: T): Omit<T, 'repo' | 'number'> {
  const { repo: _r, number: _n, ...rest } = c;
  return rest;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function verifyJwt(token: string, app: NonNullable<FakeGitHubOptions['app']>, now: Date): boolean {
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) return false;
  const ok = createVerify('RSA-SHA256')
    .update(`${header}.${payload}`)
    .verify(app.publicKey, signature, 'base64url');
  if (!ok) return false;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as {
    iat: number;
    exp: number;
    iss: string;
  };
  const t = now.getTime() / 1000;
  return (
    claims.iss === app.iss && claims.iat <= t && claims.exp > t && claims.exp - claims.iat <= 600
  );
}
