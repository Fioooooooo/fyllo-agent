// Open a pull request from the ticket's branch in a watched repository (design 06).
import {
  type TicketInfo,
  type ToolDefinition,
  type ToolInput,
  type ToolInputIssue,
  type ToolResult,
  toolInput,
} from '@fyllo-agent/core';
import { type GitHubClient, GitHubError } from './client.js';
import { watchedRepo } from './resources.js';
import type { GhPull } from './types.js';

/** The application's repository and branch policy for pull requests. */
export interface GitHubToolsWorkspace {
  /** Throws for an unknown name, or an omitted one with several repositories. */
  repositoryName(name: string | undefined): string;
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
    repository: string,
  ): Promise<{ url: string; base: string; branch: string } | undefined>;
}
export interface GitHubToolsOptions {
  workspace: GitHubToolsWorkspace;
  /**
   * The watched repository (`owner/repo`) a clone URL names; `undefined` when none. Default: an
   * HTTPS URL on github.com. Tests map a local path.
   */
  repoOf?(url: string): string | undefined;
}

interface GitHubToolsEnv {
  repos: readonly string[];
  client: GitHubClient;
  repoOf(url: string): string | undefined;
}

const error = (text: string): ToolResult => ({ text, isError: true });

export function githubTools(env: GitHubToolsEnv, options: GitHubToolsOptions): ToolDefinition[] {
  const { client } = env;
  const { workspace, repoOf } = options;
  const openPr: ToolDefinition<{
    repository?: string;
    title: string;
    body: string;
    base?: string;
    draft?: boolean;
  }> = {
    name: 'github_open_pr',
    description:
      'Open a pull request from this ticket\'s branch (push it first). The body should state the cause, the fix and the evidence, and reference the issue ("Fixes #123"). If a pull request from the branch is already open, returns it instead. `base` defaults to the branch the work started from.',
    input: objectInput({
      repository: {
        type: 'string',
        optional: true,
        description:
          'Repository name assigned by the application. Required when more than one repository is available.',
      },
      title: { type: 'string', min: 1, max: 256, description: 'The title.' },
      body: { type: 'string', max: 60_000, description: 'The description, Markdown.' },
      base: { type: 'string', min: 1, optional: true, description: 'The branch to merge into.' },
      draft: { type: 'boolean', optional: true, description: 'Open it as a draft pull request.' },
    }),
    risk: 'draft',
    async invoke(args, ctx) {
      const repository = workspace.repositoryName(args.repository);
      const checkout = await workspace.checkout(ctx.ticket, repository);
      if (!checkout)
        return error('No pull request opened. This ticket has no git workspace checkout.');
      const { url, branch, base } = checkout;
      const mapped = repoOf?.(url);
      const repo = repoOf ? mapped && watchedRepo(env.repos, mapped) : env.repoOf(url);
      if (!repo)
        return error(
          `No pull request opened. The workspace's repository (${url}) is not one this GitHub Source watches.`,
        );
      const owner = repo.split('/')[0];
      // A call repeated after a crash (or by the worker) returns the open one.
      const open = await client.request<GhPull[]>('GET', `/repos/${repo}/pulls`, {
        query: { head: `${owner}:${branch}`, state: 'open', per_page: 1 },
        signal: ctx.signal,
      });
      const existing = open.data?.[0];
      if (existing) {
        return {
          text: `Pull request #${existing.number} from ${branch} is already open: ${existing.html_url}\nPushing the branch again updates it.`,
          data: { number: existing.number, url: existing.html_url, existing: true },
        };
      }
      try {
        const created = await client.request<GhPull>('POST', `/repos/${repo}/pulls`, {
          body: {
            title: ctx.redact(args.title),
            body: ctx.redact(args.body),
            head: branch,
            base: args.base ?? base,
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

  return [openPr];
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
