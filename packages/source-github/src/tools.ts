// The GitHub host tools (design 06, "The GitHub tools"): push the ticket's branch and open its
// pull request. They act only on what the ticket's work created (its branch, and the pull
// request whose head is that branch) and never message people.
import {
  type TicketInfo,
  type ToolDefinition,
  type ToolInputIssue,
  type ToolResult,
  toolInput,
} from '@fyllo-agent/core';
import { type GitHubClient, GitHubError } from './client.js';
import type { GhPull } from './types.js';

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
   * HTTPS URL on github.com. Tests map a local path.
   */
  repoOf?(url: string): string | undefined;
}

/** What the tools get from the Source. */
export interface GitHubToolsEnv {
  client: GitHubClient;
  repos: readonly string[];
  /** `https://github.com`. */
  webBase: string;
  repoOf(url: string): string | undefined;
}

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
          text: `Pull request #${existing.number} from ${t.branch} is already open: ${existing.html_url}\nPushing the branch again updates it.`,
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

  return [pushBranch, openPr];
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
