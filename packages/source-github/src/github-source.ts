import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  OutboundMessage,
  PageRequest,
  ResourcePage,
  SendResult,
  Source,
  SourceContext,
  ToolDefinition,
  TriggerInput,
} from '@fyllo-agent/core';
import { createClient, type GitHubAuth, type GitHubClient, GitHubError } from './client.js';
import { commentTrigger, eventTrigger, type MapContext, openedTrigger } from './map.js';
import {
  COMMENTS_PER_PAGE,
  commentOnIssue,
  commentPage,
  commentsPage,
  commentsWindow,
  issuePage,
  parseRef,
  threadOfRef,
} from './resources.js';
import { type GitHubToolsOptions, githubTools } from './tools.js';
import type { GhComment, GhIssue, GhIssueEvent, GhUser } from './types.js';

export interface GitHubSourceOptions {
  /** Source instance id: the prefix of Trigger ids and threads. Default `github`. */
  id?: string;
  /** Repositories to watch, as `owner/repo`. */
  repos: string[];
  auth: GitHubAuth;
  /**
   * The agent's GitHub identity. `login` defaults to the token's user, or the App's bot user.
   * `mentions` are the handles that address the agent; default `@<login>` without `[bot]`.
   */
  agent?: { login?: string; mentions?: string[] };
  /** How often to poll. Default 60 s. */
  pollIntervalMs?: number;
  /**
   * On the very first start, also take issues, comments and events from this time on.
   * Default: nothing from before the first start.
   */
  backfillSince?: Date;
  /** The webhook secret. Without it, `webhook()` refuses every delivery. */
  webhookSecret?: string;
  /** Default `https://api.github.com`. For GitHub Enterprise Server: `https://<host>/api/v3`. */
  baseUrl?: string;
  /** Default the global `fetch`. Tests pass `fakeGitHub().fetch`. */
  fetch?: typeof fetch;
  /** Default the system clock. */
  clock?: () => Date;
  /** Minimum time between two writes. Default 1000 ms (GitHub's advice). */
  writeIntervalMs?: number;
}

export interface WebhookRequest {
  /** Header names in any case; Node's `req.headers` fits as is. */
  headers: Record<string, string | string[] | undefined>;
  /** The raw body, exactly as received: the signature covers these bytes. */
  body: string | Uint8Array;
}

export interface WebhookResponse {
  status: number;
  body: string;
}

export interface GitHubSource extends Source {
  /**
   * Handles a webhook delivery: checks `X-Hub-Signature-256`, then schedules a sync of the
   * issue it names. Respond with the returned status; it never throws.
   */
  webhook(request: WebhookRequest): Promise<WebhookResponse>;
  /** Polls every repository now and resolves when done. For tests and operations. */
  sync(): Promise<void>;
  /**
   * Credentials for `gitWorkspace({ credentials })`: for an HTTPS URL of a watched repository on
   * this Source's GitHub host, the token (or a fresh installation token) as
   * `{ username: 'x-access-token', password }`; `undefined` for any other URL.
   */
  gitCredentials(url: string): Promise<{ username: string; password: string } | undefined>;
  /**
   * The GitHub host tools for workers, on this Source's client: `github_push_branch`,
   * `github_open_pr`, `github_update_pr`, `github_search_issues`. They act on the ticket's
   * branch in `workspace` and the pull request from it, in the watched repository its checkout
   * was cloned from.
   */
  tools(options: GitHubToolsOptions): ToolDefinition[];
}

interface RepoState {
  /** Nothing created before it becomes a Trigger. */
  baseline: Date;
  /** The newest `updated_at` seen. The next poll asks for changes since shortly before it. */
  cursor: Date;
}

/** Overlap between polls, against clock skew and late listing. Refetches dedup by id. */
const OVERLAP_MS = 2 * 60_000;

/**
 * A Source for GitHub issues (design 06, "The GitHub Source"). Polls the REST API (the source
 * of truth) and takes webhooks as nudges to sync one issue at once. Posts messages as issue
 * comments with a hidden marker, so a retried send never posts twice. Workers read an issue,
 * its comments and one comment as they are now (`read`, `threadOf`). Pull requests are
 * skipped for now.
 */
export function githubSource(options: GitHubSourceOptions): GitHubSource {
  const id = options.id ?? 'github';
  const repos = [...new Set(options.repos)];
  for (const repo of repos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`repo '${repo}' must be 'owner/repo'`);
  }
  const clock = options.clock ?? (() => new Date());
  const gitHost = gitHostOf(options.baseUrl ?? 'https://api.github.com');
  const pollIntervalMs = options.pollIntervalMs ?? 60_000;
  const client: GitHubClient = createClient({
    auth: options.auth,
    baseUrl: options.baseUrl ?? 'https://api.github.com',
    fetch: options.fetch ?? globalThis.fetch,
    clock,
    writeIntervalMs: options.writeIntervalMs ?? 1000,
  });

  let ctx: SourceContext | undefined;
  let self: GhUser | undefined;
  let mentions: string[] = options.agent?.mentions ?? [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  /** Work runs one piece at a time: polls and nudges never overlap. */
  let work: Promise<unknown> = Promise.resolve();
  /** Per repository: the ETag of the last fully processed listing, and the `since` it was for. */
  const etags = new Map<string, { since: string; etag: string }>();

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = work.then(fn);
    work = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function identity(): Promise<GhUser> {
    if (self) return self;
    let user: GhUser;
    if (options.agent?.login) {
      user = await get<GhUser>(`/users/${encodeURIComponent(options.agent.login)}`);
    } else if ('token' in options.auth) {
      user = await get<GhUser>('/user');
    } else {
      const app = (await client.request<{ slug: string }>('GET', '/app', { jwt: true })).data;
      if (!app) throw new GitHubError('GET /app returned nothing', 0, true);
      user = await get<GhUser>(`/users/${encodeURIComponent(`${app.slug}[bot]`)}`);
    }
    self = user;
    if (!options.agent?.mentions) mentions = [`@${user.login.replace(/\[bot\]$/, '')}`];
    ctx?.log.info('github: acting as', { source: id, login: user.login, userId: user.id });
    return user;
  }

  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const res = await client.request<T>('GET', path, signal ? { signal } : {});
    if (res.data === undefined) throw new GitHubError(`GET ${path} returned nothing`, 0, true);
    return res.data;
  }

  async function repoState(repo: string): Promise<RepoState> {
    const c = ctx as SourceContext;
    const key = `repo/${repo}`;
    const stored = await c.state.get<RepoState>(key);
    if (stored) return stored;
    const baseline = options.backfillSince ?? clock();
    const fresh = { baseline, cursor: baseline };
    await c.state.set(key, fresh);
    return fresh;
  }

  function mapContext(repo: string): MapContext {
    return { source: id, repo, mentions };
  }

  /** Every Trigger of one issue since `since`, in time order, without the agent's own. */
  async function issueTriggers(
    repo: string,
    issue: GhIssue,
    since: Date,
    baseline: Date,
  ): Promise<TriggerInput[]> {
    const me = await identity();
    const m = mapContext(repo);
    const out: { trigger: TriggerInput; by: GhUser | null }[] = [];
    if (Date.parse(issue.created_at) >= baseline.getTime()) {
      out.push({ trigger: openedTrigger(m, issue), by: issue.user });
    }
    const path = `/repos/${repo}/issues/${issue.number}`;
    const comments = await client.paginate<GhComment>(`${path}/comments`, {
      since: since.toISOString(),
    });
    for (const comment of comments) {
      if (Date.parse(comment.created_at) < baseline.getTime()) continue;
      out.push({ trigger: commentTrigger(m, issue, comment), by: comment.user });
    }
    const events = await client.paginate<GhIssueEvent>(`${path}/events`);
    const from = Math.max(baseline.getTime(), since.getTime());
    for (const event of events) {
      if (Date.parse(event.created_at) < from) continue;
      const trigger = eventTrigger(m, issue, event);
      if (trigger) out.push({ trigger, by: event.actor });
    }
    return out
      .filter((t) => t.by?.id !== me.id)
      .map((t) => t.trigger)
      .sort((a, b) => a.at.getTime() - b.at.getTime() || order(a) - order(b));
  }

  async function receiveAll(triggers: TriggerInput[]): Promise<void> {
    const c = ctx;
    if (!c) return;
    for (const trigger of triggers) await c.receive(trigger);
  }

  async function pollRepo(repo: string): Promise<void> {
    const state = await repoState(repo);
    const since = new Date(state.cursor.getTime() - OVERLAP_MS);
    const path = `/repos/${repo}/issues`;
    const query = {
      state: 'all',
      sort: 'updated',
      direction: 'asc',
      since: since.toISOString(),
      per_page: 100,
    };
    const known = etags.get(repo);
    const etag = known?.since === since.toISOString() ? known.etag : undefined;
    const first = await client.request<GhIssue[]>('GET', path, {
      query,
      ...(etag ? { etag } : {}),
    });
    if (first.status === 304) return; // nothing changed, and free of rate limit
    const issues = [...(first.data ?? [])];
    if (first.next) issues.push(...(await client.paginate<GhIssue>(first.next)));

    let cursor = state.cursor;
    for (const issue of issues) {
      const updated = new Date(issue.updated_at);
      if (updated > cursor) cursor = updated;
      if (issue.pull_request !== undefined) continue; // pull requests come in M5
      await receiveAll(await issueTriggers(repo, issue, since, state.baseline));
    }
    if (cursor > state.cursor) {
      await (ctx as SourceContext).state.set(`repo/${repo}`, { ...state, cursor });
    }
    // Only now: a 304 must never hide issues that a failed poll didn't finish.
    etags.delete(repo);
    if (first.etag && cursor.getTime() === state.cursor.getTime()) {
      etags.set(repo, { since: since.toISOString(), etag: first.etag });
    }
  }

  async function pollAll(): Promise<void> {
    await identity();
    for (const repo of repos) await pollRepo(repo);
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void serial(pollAll).then(
        () => schedule(pollIntervalMs),
        (error) => {
          const wait = error instanceof GitHubError && error.waitMs ? error.waitMs : 0;
          ctx?.log.warn('github: poll failed', { source: id, error: String(error) });
          schedule(Math.max(pollIntervalMs, wait));
        },
      );
    }, delayMs);
  }

  async function nudge(repo: string, number: number): Promise<void> {
    if (stopped) return;
    const state = await repoState(repo);
    const issue = await get<GhIssue>(`/repos/${repo}/issues/${number}`);
    if (issue.pull_request !== undefined) return;
    const since = new Date(state.cursor.getTime() - OVERLAP_MS);
    await receiveAll(await issueTriggers(repo, issue, since, state.baseline));
  }

  /** `Source.read`: the issue, its comments, or one comment now; `null` when gone or foreign. */
  async function readRef(
    ref: string,
    page: PageRequest,
    signal: AbortSignal,
  ): Promise<ResourcePage | null> {
    const parsed = parseRef(ref);
    const repo = parsed && repos.find((r) => r.toLowerCase() === parsed.repo.toLowerCase());
    if (!parsed || !repo) return null;
    const { number } = parsed;
    const issuePath = `/repos/${repo}/issues/${number}`;
    try {
      if (parsed.part === 'comment') {
        const comment = await get<GhComment>(
          `/repos/${repo}/issues/comments/${parsed.comment}`,
          signal,
        );
        // Comment ids are global: one from another issue is not part of this Thread.
        if (!commentOnIssue(comment, repo, number)) return null;
        return commentPage(id, repo, number, comment, page);
      }
      const issue = await get<GhIssue>(issuePath, signal);
      if (parsed.part === 'issue') return issuePage(id, repo, issue, page);
      const total = issue.comments ?? 0;
      const window = commentsWindow(total, page);
      const fetched: GhComment[] = [];
      for (const p of window.pages) {
        const res = await client.request<GhComment[]>('GET', `${issuePath}/comments`, {
          query: { per_page: COMMENTS_PER_PAGE, page: p },
          signal,
        });
        fetched.push(...(res.data ?? []));
      }
      return commentsPage(id, repo, number, total, window, fetched);
    } catch (error) {
      if (error instanceof GitHubError && error.gone) return null;
      throw error;
    }
  }

  /** The watched repository an HTTPS clone URL names on this Source's GitHub host. */
  function watchedRepoOf(url: string): string | undefined {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return undefined;
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return undefined;
    if (u.host.toLowerCase() !== gitHost) return undefined;
    const m = /^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u.pathname);
    if (!m) return undefined;
    const name = `${m[1]}/${m[2]}`.toLowerCase();
    return repos.find((r) => r.toLowerCase() === name);
  }

  async function findSent(repo: string, number: number, marker: string, me: GhUser) {
    const comments = await client.paginate<GhComment>(`/repos/${repo}/issues/${number}/comments`);
    return comments.find((c) => c.user?.id === me.id && c.body?.includes(marker));
  }

  return {
    id,
    kind: 'github',

    async start(c) {
      ctx = c;
      stopped = false;
      try {
        await identity();
      } catch (error) {
        // Bad credentials or a wrong login won't fix themselves: fail the start.
        if (error instanceof GitHubError && !error.retry) {
          stopped = true;
          ctx = undefined;
          throw new Error(`github source '${id}': ${error.message}`);
        }
        c.log.warn('github: identity not resolved yet; will retry', { error: String(error) });
      }
      for (const repo of repos) await repoState(repo);
      schedule(0);
    },

    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await work;
      ctx = undefined;
    },

    sync() {
      if (!ctx) return Promise.reject(new Error(`github source '${id}' is not started`));
      return serial(pollAll);
    },

    async send(msg: OutboundMessage): Promise<SendResult> {
      const target = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(msg.to.target);
      if (!target) {
        return {
          ok: false,
          retry: false,
          reason: `target '${msg.to.target}' is not 'owner/repo#number'`,
        };
      }
      const repo = target[1] as string;
      const number = Number(target[2]);
      const marker = `<!-- fyllo:message:${msg.id} -->`;
      try {
        const me = await identity();
        const existing = await findSent(repo, number, marker, me);
        if (existing) return { ok: true, messageId: String(existing.id) };
        const res = await client.request<GhComment>(
          'POST',
          `/repos/${repo}/issues/${number}/comments`,
          {
            body: { body: `${msg.text}\n\n${marker}` },
          },
        );
        if (!res.data) return { ok: false, retry: true, reason: 'GitHub returned no comment' };
        return { ok: true, messageId: String(res.data.id) };
      } catch (error) {
        if (!(error instanceof GitHubError)) {
          return { ok: false, retry: true, reason: String(error) };
        }
        return error.gone
          ? { ok: false, retry: false, gone: true, reason: error.message }
          : { ok: false, retry: error.retry, reason: error.message };
      }
    },

    async gitCredentials(url) {
      if (!watchedRepoOf(url)) return undefined;
      return { username: 'x-access-token', password: await client.token() };
    },

    tools: (toolOptions) =>
      githubTools(
        { client, repos, webBase: `https://${gitHost}`, repoOf: watchedRepoOf },
        toolOptions,
      ),

    threadOf: (ref) => threadOfRef(id, repos, ref),

    read: (ref, page, { signal }) => readRef(ref, page, signal),

    async webhook(request) {
      try {
        return await handleWebhook(request);
      } catch (error) {
        ctx?.log.error('github: webhook failed', { source: id, error: String(error) });
        return { status: 500, body: 'error' };
      }
    },
  };

  async function handleWebhook(request: WebhookRequest): Promise<WebhookResponse> {
    const secret = options.webhookSecret;
    if (!secret) return { status: 404, body: 'webhooks are not configured' };
    const header = (name: string) => {
      const entry = Object.entries(request.headers).find(([k]) => k.toLowerCase() === name);
      const value = entry?.[1];
      return Array.isArray(value) ? value[0] : value;
    };
    const raw =
      typeof request.body === 'string' ? Buffer.from(request.body) : Buffer.from(request.body);
    if (!verifySignature(secret, raw, header('x-hub-signature-256'))) {
      return { status: 401, body: 'bad signature' };
    }
    const event = header('x-github-event');
    if (event === 'ping') return { status: 200, body: 'pong' };
    if (event !== 'issues' && event !== 'issue_comment') return { status: 202, body: 'ignored' };
    if (stopped || !ctx) return { status: 503, body: 'not started' };
    const payload = JSON.parse(raw.toString('utf8')) as {
      repository?: { full_name?: string };
      issue?: { number?: number; pull_request?: unknown };
    };
    const repo = payload.repository?.full_name;
    const number = payload.issue?.number;
    if (!repo || typeof number !== 'number') return { status: 400, body: 'no issue in payload' };
    if (!repos.includes(repo) || payload.issue?.pull_request !== undefined) {
      return { status: 202, body: 'ignored' };
    }
    void serial(() => nudge(repo, number)).catch((error) =>
      ctx?.log.warn('github: webhook sync failed; the next poll catches up', {
        source: id,
        repo,
        number,
        error: String(error),
      }),
    );
    return { status: 202, body: 'accepted' };
  }
}

/** `X-Hub-Signature-256`: `sha256=` + hex HMAC-SHA256 of the raw body, compared in constant time. */
export function verifySignature(
  secret: string,
  body: Uint8Array,
  header: string | undefined,
): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Within one instant: opened first, then events, then comments. */
function order(t: TriggerInput): number {
  if (t.kind === 'issue.opened') return 0;
  return t.kind === 'issue.comment' ? 2 : 1;
}

/** Where repositories are cloned from: `github.com` for `api.github.com`, else the API's host. */
export function gitHostOf(baseUrl: string): string {
  const host = new URL(baseUrl).host.toLowerCase();
  return host === 'api.github.com' ? 'github.com' : host;
}
