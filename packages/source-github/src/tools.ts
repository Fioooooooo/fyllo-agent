// The GitHub host tools (design 06, "The GitHub tools", v0.27): push the ticket's branch, open
// and update its pull request, search issues. They act only on what the ticket's work created
// (its branch, and the pull request whose head is that branch) and never message people.
import {
  type TicketInfo,
  type ToolDefinition,
  type ToolInputIssue,
  type ToolResult,
  toolInput,
} from '@fyllo-agent/core';
import { type GitHubClient, GitHubError } from './client.js';
import { labelsOf } from './map.js';
import type { GhPull, GhSearchItem } from './types.js';

/**
 * What the tools need from the ticket's git workspace; `gitWorkspace` from
 * `@fyllo-agent/workspace-git` has both.
 */
export interface GitHubToolsWorkspace {
  /** What the ticket's checkout was made from; `undefined` without one. */
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
  ): Promise<{ url: string; base: string; branch: string } | undefined>;
  /** Pushes the ticket's branch; throws an error named `GitPushError` for what the worker can fix. */
  push(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { signal: AbortSignal },
  ): Promise<{ url: string; branch: string; commit: string; created: boolean; upToDate: boolean }>;
}

export interface GitHubToolsOptions {
  workspace: GitHubToolsWorkspace;
  /**
   * The watched repository (`owner/repo`) a clone URL names; `undefined` when none. Default: an
   * HTTPS URL on this Source's GitHub host. Tests map a local path.
   */
  repoOf?(url: string): string | undefined;
}

/** What the tools get from the Source. */
export interface GitHubToolsEnv {
  client: GitHubClient;
  repos: readonly string[];
  /** `https://github.com`, or the GitHub Enterprise Server's address. */
  webBase: string;
  repoOf(url: string): string | undefined;
}

export const SEARCH_LIMIT_DEFAULT = 10;
export const SEARCH_LIMIT_MAX = 30;
const PREVIEW_CHARS = 300;
/** Qualifiers that name repositories; several `repo:` are ORed, so one would widen the search. */
const SCOPE_QUALIFIER = /(^|[^\w])(repo|org|user|owner):/i;

const error = (text: string): ToolResult => ({ text, isError: true });

/** The tools, in the order a bug fix uses them. */
export function githubTools(env: GitHubToolsEnv, options: GitHubToolsOptions): ToolDefinition[] {
  const { client } = env;
  const { workspace } = options;
  const repoOf = options.repoOf ?? env.repoOf;

  /** The ticket's repository and branch, or why there are none. */
  async function target(
    ticket: TicketInfo,
  ): Promise<{ repo: string; branch: string; base: string } | { problem: string }> {
    const made = await workspace.checkout(ticket);
    if (!made) return { problem: 'This ticket has no git workspace checkout.' };
    const repo = repoOf(made.url);
    if (!repo) {
      return {
        problem: `The workspace's repository (${made.url}) is not one this GitHub Source watches.`,
      };
    }
    return { repo, branch: made.branch, base: made.base };
  }

  /** The ticket's own pull request `number`, or why it isn't. */
  async function ownPull(
    t: { repo: string; branch: string },
    number: number,
    signal: AbortSignal,
  ): Promise<GhPull | string> {
    let pull: GhPull | undefined;
    try {
      pull = (await client.request<GhPull>('GET', `/repos/${t.repo}/pulls/${number}`, { signal }))
        .data;
    } catch (e) {
      if (e instanceof GitHubError && e.gone)
        return `There is no pull request #${number} in ${t.repo}.`;
      throw e;
    }
    if (!pull) return `There is no pull request #${number} in ${t.repo}.`;
    const headRepo = pull.head.repo?.full_name ?? '';
    if (pull.head.ref !== t.branch || headRepo.toLowerCase() !== t.repo.toLowerCase()) {
      return `Pull request #${number} is not this ticket's: its head is ${headRepo || '(deleted)'}:${pull.head.ref}, and only the pull request from ${t.branch} can be changed.`;
    }
    return pull;
  }

  const pushBranch: ToolDefinition<Record<string, never>> = {
    name: 'github_push_branch',
    description:
      "Push this ticket's branch to GitHub (fast-forward only). Commit your changes in the workspace first. Returns the commit and a link to compare it with the base.",
    input: toolInput({
      jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
      validate: (value) => objectOf(value, [], () => ({})),
    }),
    risk: 'draft',
    async invoke(_args, ctx) {
      const t = await target(ctx.ticket);
      if ('problem' in t) return error(`Not pushed. ${t.problem}`);
      let pushed: Awaited<ReturnType<GitHubToolsWorkspace['push']>>;
      try {
        pushed = await workspace.push(ctx.ticket, { signal: ctx.signal });
      } catch (e) {
        if (e instanceof Error && e.name === 'GitPushError')
          return error(`Not pushed: ${e.message}`);
        throw e;
      }
      const what = pushed.upToDate
        ? `${pushed.branch} is already at ${short(pushed.commit)} on GitHub; nothing new to push.`
        : `Pushed ${pushed.branch} at ${short(pushed.commit)} to ${t.repo}${pushed.created ? ' (new branch)' : ''}.`;
      const compare = `${env.webBase}/${t.repo}/compare/${encodeURIComponent(t.base)}...${encodeURIComponent(pushed.branch)}`;
      return {
        text: `${what}\nCompare: ${compare}`,
        data: { repo: t.repo, ...pushed },
      };
    },
  };

  const openPr: ToolDefinition<{ title: string; body: string; base?: string; draft?: boolean }> = {
    name: 'github_open_pr',
    description:
      'Open a pull request from this ticket\'s branch (push it first with github_push_branch). The body should state the cause, the fix and the evidence, and reference the issue ("Fixes #123"). If a pull request from the branch is already open, returns it instead. `base` defaults to the branch the work started from.',
    input: toolInput({
      jsonSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 256, description: 'The title.' },
          body: { type: 'string', maxLength: 60_000, description: 'The description, Markdown.' },
          base: { type: 'string', minLength: 1, description: 'The branch to merge into.' },
          draft: { type: 'boolean', description: 'Open it as a draft pull request.' },
        },
        required: ['title', 'body'],
        additionalProperties: false,
      },
      validate: (value) =>
        objectOf(value, ['title', 'body', 'base', 'draft'], (v, issues) => {
          const title = text(v, 'title', issues, { min: 1, max: 256 });
          const body = text(v, 'body', issues, { max: 60_000 });
          const base = text(v, 'base', issues, { min: 1, optional: true });
          const draft = flag(v, 'draft', issues);
          return {
            title: title as string,
            body: body as string,
            ...(base !== undefined ? { base } : {}),
            ...(draft !== undefined ? { draft } : {}),
          };
        }),
    }),
    risk: 'draft',
    async invoke(args, ctx) {
      const t = await target(ctx.ticket);
      if ('problem' in t) return error(`No pull request opened. ${t.problem}`);
      const owner = t.repo.split('/')[0];
      // A call repeated after a crash (or by the worker) returns the open one.
      const open = await client.request<GhPull[]>('GET', `/repos/${t.repo}/pulls`, {
        query: { head: `${owner}:${t.branch}`, state: 'open', per_page: 1 },
        signal: ctx.signal,
      });
      const existing = open.data?.[0];
      if (existing) {
        return {
          text: `Pull request #${existing.number} from ${t.branch} is already open: ${existing.html_url}\nChange it with github_update_pr.`,
          data: { number: existing.number, url: existing.html_url, existing: true },
        };
      }
      try {
        const created = await client.request<GhPull>('POST', `/repos/${t.repo}/pulls`, {
          body: {
            title: ctx.redact(args.title),
            body: ctx.redact(args.body),
            head: t.branch,
            base: args.base ?? t.base,
            draft: args.draft ?? false,
          },
          signal: ctx.signal,
        });
        const pull = created.data;
        if (!pull) throw new GitHubError('GitHub returned no pull request', created.status, true);
        return {
          text: `Opened pull request #${pull.number}: ${pull.html_url}`,
          data: { number: pull.number, url: pull.html_url, existing: false },
        };
      } catch (e) {
        if (e instanceof GitHubError && e.status === 422) {
          return error(`No pull request opened. ${e.message}`);
        }
        throw e;
      }
    },
  };

  const updatePr: ToolDefinition<{
    number: number;
    title?: string;
    body?: string;
    state?: 'open' | 'closed';
  }> = {
    name: 'github_update_pr',
    description:
      "Change this ticket's own pull request: its title, its body, or close or reopen it. Other pull requests are refused.",
    input: toolInput({
      jsonSchema: {
        type: 'object',
        properties: {
          number: { type: 'integer', minimum: 1, description: 'The pull request number.' },
          title: { type: 'string', minLength: 1, maxLength: 256 },
          body: { type: 'string', maxLength: 60_000 },
          state: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['number'],
        additionalProperties: false,
      },
      validate: (value) =>
        objectOf(value, ['number', 'title', 'body', 'state'], (v, issues) => {
          const number = v.number;
          if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
            issues.push({
              message: 'expected a pull request number (integer ≥ 1)',
              path: ['number'],
            });
          }
          const title = text(v, 'title', issues, { min: 1, max: 256, optional: true });
          const body = text(v, 'body', issues, { max: 60_000, optional: true });
          const state = v.state;
          if (state !== undefined && state !== 'open' && state !== 'closed') {
            issues.push({ message: "expected 'open' or 'closed'", path: ['state'] });
          }
          if (title === undefined && body === undefined && state === undefined) {
            issues.push({ message: 'give at least one of title, body, state' });
          }
          return {
            number: number as number,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(state !== undefined ? { state: state as 'open' | 'closed' } : {}),
          };
        }),
    }),
    risk: 'draft',
    async invoke(args, ctx) {
      const t = await target(ctx.ticket);
      if ('problem' in t) return error(`Not updated. ${t.problem}`);
      const pull = await ownPull(t, args.number, ctx.signal);
      if (typeof pull === 'string') return error(`Not updated. ${pull}`);
      const change: Record<string, string> = {};
      if (args.title !== undefined) change.title = ctx.redact(args.title);
      if (args.body !== undefined) change.body = ctx.redact(args.body);
      if (args.state !== undefined) change.state = args.state;
      try {
        const updated = await client.request<GhPull>(
          'PATCH',
          `/repos/${t.repo}/pulls/${args.number}`,
          { body: change, signal: ctx.signal },
        );
        const p = updated.data ?? pull;
        return {
          text: `Updated pull request #${p.number} (${Object.keys(change).join(', ')}); it is ${p.state}: ${p.html_url}`,
          data: { number: p.number, url: p.html_url, state: p.state },
        };
      } catch (e) {
        if (e instanceof GitHubError && e.status === 422) return error(`Not updated. ${e.message}`);
        throw e;
      }
    },
  };

  const searchIssues: ToolDefinition<{
    query: string;
    state?: 'open' | 'closed' | 'all';
    limit?: number;
  }> = {
    name: 'github_search_issues',
    description: `Search issues in the watched repositories (${env.repos.join(', ')}) with GitHub's search syntax, e.g. "login crash in:title" or "label:bug timeout". Don't add repo:, org: or user:; the tool limits the search itself. Pull requests only with is:pr. Returns at most \`limit\` results (default ${SEARCH_LIMIT_DEFAULT}, at most ${SEARCH_LIMIT_MAX}), newest match first.`,
    input: toolInput({
      jsonSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          state: { type: 'string', enum: ['open', 'closed', 'all'] },
          limit: { type: 'integer', minimum: 1, maximum: SEARCH_LIMIT_MAX },
        },
        required: ['query'],
        additionalProperties: false,
      },
      validate: (value) =>
        objectOf(value, ['query', 'state', 'limit'], (v, issues) => {
          const query = text(v, 'query', issues, { min: 1, max: 200 });
          if (query !== undefined && SCOPE_QUALIFIER.test(query)) {
            issues.push({
              message:
                'leave out repo:, org: and user:; the search covers the watched repositories',
              path: ['query'],
            });
          }
          const state = v.state;
          if (state !== undefined && state !== 'open' && state !== 'closed' && state !== 'all') {
            issues.push({ message: "expected 'open', 'closed' or 'all'", path: ['state'] });
          }
          const limit = v.limit;
          if (
            limit !== undefined &&
            (typeof limit !== 'number' ||
              !Number.isInteger(limit) ||
              limit < 1 ||
              limit > SEARCH_LIMIT_MAX)
          ) {
            issues.push({
              message: `expected an integer from 1 to ${SEARCH_LIMIT_MAX}`,
              path: ['limit'],
            });
          }
          return {
            query: query as string,
            ...(state !== undefined ? { state: state as 'open' | 'closed' | 'all' } : {}),
            ...(limit !== undefined ? { limit: limit as number } : {}),
          };
        }),
    }),
    risk: 'read',
    async invoke(args, ctx) {
      const parts = [args.query];
      if (!/(^|\s)(is|type):/i.test(args.query)) parts.push('is:issue');
      if (args.state === 'open' || args.state === 'closed') parts.push(`is:${args.state}`);
      parts.push(...env.repos.map((r) => `repo:${r}`));
      const res = await client.request<{ total_count: number; items: GhSearchItem[] }>(
        'GET',
        '/search/issues',
        {
          query: { q: parts.join(' '), per_page: args.limit ?? SEARCH_LIMIT_DEFAULT },
          signal: ctx.signal,
        },
      );
      const watched = new Set(env.repos.map((r) => r.toLowerCase()));
      const items = (res.data?.items ?? [])
        .map((i) => ({ ...i, repo: i.repository_url.replace(/^.*\/repos\//, '') }))
        // GitHub limits the search already; a result from elsewhere is dropped all the same.
        .filter((i) => watched.has(i.repo.toLowerCase()))
        .map((i) => {
          const body = (i.body ?? '').trim();
          return {
            number: i.number,
            repo: i.repo,
            title: i.title,
            state: i.state,
            ...(i.pull_request !== undefined ? { pullRequest: true } : {}),
            labels: labelsOf(i),
            url: i.html_url,
            preview:
              body.length > PREVIEW_CHARS
                ? `${body.slice(0, PREVIEW_CHARS)}… (${body.length} chars)`
                : body,
          };
        });
      const total = res.data?.total_count ?? items.length;
      return {
        text: JSON.stringify({ total, shown: items.length, items }, null, 2),
        data: { total, items },
      };
    },
  };

  return [pushBranch, openPr, updatePr, searchIssues];
}

function short(commit: string): string {
  return commit.slice(0, 7);
}

/** Validates an arguments object with `keys` and `read`; any issue rejects the call. */
function objectOf<A>(
  value: unknown,
  keys: readonly string[],
  read: (v: Record<string, unknown>, issues: ToolInputIssue[]) => A,
): { value: A } | { issues: ToolInputIssue[] } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { issues: [{ message: 'expected an object' }] };
  }
  const issues: ToolInputIssue[] = Object.keys(value)
    .filter((k) => !keys.includes(k))
    .map((k) => ({ message: `unknown argument '${k}'`, path: [k] }));
  const result = read(value as Record<string, unknown>, issues);
  return issues.length > 0 ? { issues } : { value: result };
}

function text(
  v: Record<string, unknown>,
  key: string,
  issues: ToolInputIssue[],
  limits: { min?: number; max?: number; optional?: boolean },
): string | undefined {
  const value = v[key];
  if (value === undefined && limits.optional) return undefined;
  if (typeof value !== 'string') {
    issues.push({ message: 'expected a string', path: [key] });
    return undefined;
  }
  if (limits.min !== undefined && value.length < limits.min) {
    issues.push({ message: `expected at least ${limits.min} character(s)`, path: [key] });
  }
  if (limits.max !== undefined && value.length > limits.max) {
    issues.push({ message: `expected at most ${limits.max} characters`, path: [key] });
  }
  return value;
}

function flag(
  v: Record<string, unknown>,
  key: string,
  issues: ToolInputIssue[],
): boolean | undefined {
  const value = v[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    issues.push({ message: 'expected true or false', path: [key] });
    return undefined;
  }
  return value;
}
