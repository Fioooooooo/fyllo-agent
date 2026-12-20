// The GitHub host tools (design 06, "The GitHub tools"): push the ticket's branch and open its
// pull request. They act only on what the ticket's work created (its branch, and the pull
// request whose head is that branch) and never message people.
import {
  type TicketInfo,
  type ToolDefinition,
  type ToolInput,
  type ToolInputIssue,
  type ToolResult,
  toolInput,
} from '@fyllo-agent/core';
import type { Sandbox } from '@fyllo-agent/core/spi';
import { type GitHubClient, GitHubError, WEB_URL } from './client.js';
import { watchedRepo } from './resources.js';
import type { GhPull } from './types.js';

/**
 * What the tools need from the ticket's git workspace; `gitWorkspace` from
 * `@fyllo-agent/workspace-git` satisfies this interface.
 */
export interface GitHubToolsWorkspace {
  repositoryName(name: string | undefined): string; // throws an error named 'GitRepositoryError'
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
    repository: string,
  ): Promise<
    { url: string; base: string; branch: string; state: 'acquiring' | 'ready' | 'lost' } | undefined
  >;
  push(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { repository: string; sandbox: Sandbox; signal: AbortSignal },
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

interface GitHubToolsEnv {
  repos: readonly string[];
  client: GitHubClient;
  repoOf(url: string): string | undefined;
}

const error = (text: string): ToolResult => ({ text, isError: true });

/** The tools, in the order a bug fix uses them. */
export function githubTools(env: GitHubToolsEnv, options: GitHubToolsOptions): ToolDefinition[] {
  const { client } = env;
  const { workspace } = options;
  const repoOf = options.repoOf;

  /** The ticket's repository and branch, or why there are none. */
  async function target(
    ticket: TicketInfo,
    name?: string,
  ): Promise<
    { repo: string; branch: string; base: string; repository: string } | { problem: string }
  > {
    let repository: string;
    try {
      repository = workspace.repositoryName(name);
    } catch (e) {
      if (e instanceof Error && e.name === 'GitRepositoryError') return { problem: e.message };
      throw e;
    }
    const made = await workspace.checkout(ticket, repository);
    if (made?.state !== 'ready') return { problem: 'This ticket has no git workspace checkout.' };
    const mapped = repoOf?.(made.url);
    const repo = repoOf ? mapped && watchedRepo(env.repos, mapped) : env.repoOf(made.url);
    if (!repo) {
      return {
        problem: `The workspace's repository (${made.url}) is not one this GitHub Source watches.`,
      };
    }
    return { repository, repo, branch: made.branch, base: made.base };
  }

  const repository: Field = {
    type: 'string',
    optional: true,
    description:
      "The checkout's name, as in workspace_repositories. Required when the Workspace allows more than one repository.",
  };
  const pushBranch: ToolDefinition<{ repository?: string }> = {
    name: 'github_push_branch',
    description:
      "Push this ticket's branch to GitHub (fast-forward only). Commit your changes in the workspace first. Returns the commit and a link to compare it with the base.",
    input: objectInput({ repository }),
    risk: 'draft',
    async invoke(args, ctx) {
      const t = await target(ctx.ticket, args.repository);
      if ('problem' in t) return error(`Not pushed. ${t.problem}`);
      const sandbox = ctx.workspace?.sandbox;
      if (!sandbox) return error('This ticket has no git workspace checkout.');
      let pushed: Awaited<ReturnType<GitHubToolsWorkspace['push']>>;
      try {
        pushed = await workspace.push(ctx.ticket, {
          repository: t.repository,
          sandbox,
          signal: ctx.signal,
        });
      } catch (e) {
        if (e instanceof Error && e.name === 'GitPushError')
          return error(`Not pushed: ${e.message}`);
        throw e;
      }
      const what = pushed.upToDate
        ? `${pushed.branch} is already at ${short(pushed.commit)} on GitHub; nothing new to push.`
        : `Pushed ${pushed.branch} at ${short(pushed.commit)} to ${t.repo}${pushed.created ? ' (new branch)' : ''}.`;
      const compare = `${WEB_URL}/${t.repo}/compare/${encodeURIComponent(t.base)}...${encodeURIComponent(pushed.branch)}`;
      return {
        text: `${what}\nCompare: ${compare}`,
        data: { repo: t.repo, ...pushed },
      };
    },
  };

  const openPr: ToolDefinition<{
    repository?: string;
    title: string;
    body: string;
    base?: string;
    draft?: boolean;
  }> = {
    name: 'github_open_pr',
    description:
      'Open a pull request from this ticket\'s branch (push it first with github_push_branch). The body should state the cause, the fix and the evidence, and reference the issue ("Fixes #123"). If a pull request from the branch is already open, returns it instead. `base` defaults to the branch the work started from.',
    input: objectInput({
      repository,
      title: { type: 'string', min: 1, max: 256, description: 'The title.' },
      body: { type: 'string', max: 60_000, description: 'The description, Markdown.' },
      base: { type: 'string', min: 1, optional: true, description: 'The branch to merge into.' },
      draft: { type: 'boolean', optional: true, description: 'Open it as a draft pull request.' },
    }),
    risk: 'draft',
    async invoke(args, ctx) {
      const t = await target(ctx.ticket, args.repository);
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

/** One argument: its JSON Schema and its checks come from this one description. */
type Field =
  | { type: 'string'; description: string; min?: number; max?: number; optional?: boolean }
  | { type: 'boolean'; description: string; optional?: boolean };

/**
 * A tool input for a flat object of `fields`: the JSON Schema the model sees and the validation
 * behind it. Unknown arguments and any field issue reject the call.
 */
function objectInput<A>(fields: Record<string, Field>): ToolInput<A> {
  const keys = Object.keys(fields);
  const properties: Record<string, unknown> = {};
  for (const [key, f] of Object.entries(fields)) {
    properties[key] =
      f.type === 'string'
        ? {
            type: 'string',
            ...(f.min !== undefined ? { minLength: f.min } : {}),
            ...(f.max !== undefined ? { maxLength: f.max } : {}),
            description: f.description,
          }
        : { type: 'boolean', description: f.description };
  }
  const required = keys.filter((k) => !fields[k]?.optional);
  return toolInput<A>({
    jsonSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    validate(value) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { issues: [{ message: 'expected an object' }] };
      }
      const v = value as Record<string, unknown>;
      const issues: ToolInputIssue[] = Object.keys(v)
        .filter((k) => !keys.includes(k))
        .map((k) => ({ message: `unknown argument '${k}'`, path: [k] }));
      const out: Record<string, unknown> = {};
      for (const [key, f] of Object.entries(fields)) {
        const checked = check(v[key], key, f, issues);
        if (checked !== undefined) out[key] = checked;
      }
      return issues.length > 0 ? { issues } : { value: out as A };
    },
  });
}

/** One argument's value, or `undefined` when it is absent or wrong (wrong adds an issue). */
function check(value: unknown, key: string, f: Field, issues: ToolInputIssue[]): unknown {
  if (value === undefined && f.optional) return undefined;
  if (f.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    issues.push({ message: 'expected true or false', path: [key] });
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push({ message: 'expected a string', path: [key] });
    return undefined;
  }
  if (f.min !== undefined && value.length < f.min) {
    issues.push({ message: `expected at least ${f.min} character(s)`, path: [key] });
  }
  if (f.max !== undefined && value.length > f.max) {
    issues.push({ message: `expected at most ${f.max} characters`, path: [key] });
  }
  return value;
}
