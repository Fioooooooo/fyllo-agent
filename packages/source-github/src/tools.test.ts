// The GitHub host tools (design 06, "The GitHub tools", v0.27): scoped to the ticket's branch and
// the pull request from it, in a watched repository; what they publish goes through ctx.redact.
import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { describe, expect, test } from 'vitest';
import { githubSource } from './github-source.js';
import { fakeGitHub } from './testing/index.js';
import type { GitHubToolsWorkspace } from './tools.js';

const REPO = 'acme/app';
const BRANCH = `fyllo/${TEST_TICKET.shortName}`;
const COMMIT = 'c0ffee0123456789c0ffee0123456789c0ffee01';

class GitPushError extends Error {
  override readonly name = 'GitPushError';
}

function setup(
  options: {
    workspace?: Partial<GitHubToolsWorkspace>;
    url?: string;
    checkPull?: (repo: string, head: string, base: string) => string | undefined;
  } = {},
) {
  const gh = fakeGitHub(options.checkPull ? { checkPull: options.checkPull } : {});
  const source = githubSource({
    repos: [REPO, 'acme/lib'],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
    writeIntervalMs: 0,
  });
  const pushes: string[] = [];
  const workspace: GitHubToolsWorkspace = {
    async checkout() {
      return {
        url: options.url ?? `https://api.github.test/${REPO}.git`,
        base: 'main',
        branch: BRANCH,
      };
    },
    async push(ticket) {
      pushes.push(ticket.shortName);
      return { url: '', branch: BRANCH, commit: COMMIT, created: true, upToDate: false };
    },
    ...options.workspace,
  };
  const tools = new Map(source.tools({ workspace }).map((t) => [t.name, t]));
  return { gh, tools, pushes };
}

/** Validates the arguments like the framework, then invokes the tool. */
async function call(
  tool: ToolDefinition | undefined,
  args: unknown,
  ctx: ToolContext = toolContext(),
): Promise<ToolResult> {
  if (!tool) throw new Error('no such tool');
  const checked = await tool.input['~standard'].validate(args);
  if (checked.issues) throw new Error(checked.issues.map((i) => i.message).join('; '));
  return tool.invoke(checked.value, ctx);
}

async function issues(tool: ToolDefinition | undefined, args: unknown): Promise<string[]> {
  const checked = await tool?.input['~standard'].validate(args);
  return (checked?.issues ?? []).map((i) => i.message);
}

describe('the GitHub tools', () => {
  test('come in the order a fix uses them, with their risk', () => {
    const { tools } = setup();
    expect([...tools.values()].map((t) => [t.name, t.risk])).toEqual([
      ['github_push_branch', 'draft'],
      ['github_open_pr', 'draft'],
      ['github_update_pr', 'draft'],
      ['github_search_issues', 'read'],
    ]);
  });

  test('a checkout from a repository the Source does not watch is refused, before any request', async () => {
    for (const url of ['https://api.github.test/acme/other.git', '/srv/repos/app.git']) {
      const { tools, gh, pushes } = setup({ url });
      const pushed = await call(tools.get('github_push_branch'), {});
      expect(pushed).toMatchObject({ isError: true });
      expect(pushed.text).toMatch(/not one this GitHub Source watches/);
      const opened = await call(tools.get('github_open_pr'), { title: 't', body: 'b' });
      expect(opened).toMatchObject({ isError: true });
      expect(pushes).toEqual([]);
      expect(gh.requests).toEqual([]);
    }
    const { tools } = setup({ workspace: { checkout: async () => undefined } });
    expect((await call(tools.get('github_push_branch'), {})).text).toMatch(
      /no git workspace checkout/,
    );
  });
});

describe('github_push_branch', () => {
  test("pushes the ticket's branch and links the comparison", async () => {
    const { tools, pushes } = setup();
    const result = await call(tools.get('github_push_branch'), {});
    expect(pushes).toEqual([TEST_TICKET.shortName]);
    expect(result.isError).toBeUndefined();
    expect(result.text).toBe(
      `Pushed ${BRANCH} at c0ffee0 to ${REPO} (new branch).\nCompare: https://api.github.test/${REPO}/compare/main...${encodeURIComponent(BRANCH)}`,
    );
    expect(await issues(tools.get('github_push_branch'), { branch: 'main' })).toEqual([
      "unknown argument 'branch'",
    ]);
  });

  test('a GitPushError is a tool error the worker can act on; anything else throws', async () => {
    const refused = setup({
      workspace: {
        push: async () => {
          throw new GitPushError("the repository's branch has commits this branch doesn't");
        },
      },
    });
    expect(await call(refused.tools.get('github_push_branch'), {})).toEqual({
      text: "Not pushed: the repository's branch has commits this branch doesn't",
      isError: true,
    });
    const broken = setup({
      workspace: {
        push: async () => {
          throw new Error('disk full');
        },
      },
    });
    await expect(call(broken.tools.get('github_push_branch'), {})).rejects.toThrow('disk full');
  });
});

describe('github_open_pr', () => {
  test('opens the pull request from the branch to the base, redacted; a second call returns it', async () => {
    const { tools, gh } = setup();
    const ctx = toolContext({ redact: (text) => text.replaceAll('sk-secret', '[REDACTED]') });
    const first = await call(
      tools.get('github_open_pr'),
      { title: 'Fix login (sk-secret)', body: 'Fixes #1. Token sk-secret leaked.' },
      ctx,
    );
    expect(first).toMatchObject({ data: { number: 1, existing: false } });
    expect(first.text).toMatch(/^Opened pull request #1: /);
    expect(gh.pull(REPO, 1)).toMatchObject({
      title: 'Fix login ([REDACTED])',
      body: 'Fixes #1. Token [REDACTED] leaked.',
      head: { ref: BRANCH },
      base: { ref: 'main' },
      draft: false,
    });

    const again = await call(tools.get('github_open_pr'), { title: 'Other', body: '' }, ctx);
    expect(again).toMatchObject({ data: { number: 1, existing: true } });
    expect(again.text).toMatch(/already open/);
    expect(gh.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  test('a base and draft are passed on; a pull request from another branch does not count', async () => {
    const { tools, gh } = setup();
    gh.openPull(REPO, { title: 'A person', head: 'feature', base: 'main' });
    const result = await call(tools.get('github_open_pr'), {
      title: 'Fix',
      body: '',
      base: 'release',
      draft: true,
    });
    expect(result).toMatchObject({ data: { number: 2, existing: false } });
    expect(gh.pull(REPO, 2)).toMatchObject({ base: { ref: 'release' }, draft: true });
  });

  test("GitHub's validation message reaches the worker", async () => {
    const { tools } = setup({
      checkPull: (_r, head, base) => `No commits between ${base} and ${head}`,
    });
    expect(await call(tools.get('github_open_pr'), { title: 'Fix', body: '' })).toEqual({
      text: `No pull request opened. GitHub 422: Validation Failed: No commits between main and ${BRANCH}`,
      isError: true,
    });
  });

  test('arguments are checked', async () => {
    const { tools } = setup();
    const open = tools.get('github_open_pr');
    expect(await issues(open, { title: '', body: '' })).toEqual([
      'expected at least 1 character(s)',
    ]);
    expect(await issues(open, { title: 'x' })).toEqual(['expected a string']);
    expect(await issues(open, { title: 'x', body: '', draft: 'yes' })).toEqual([
      'expected true or false',
    ]);
  });
});

describe('github_update_pr', () => {
  test("changes the ticket's own pull request, redacted", async () => {
    const { tools, gh } = setup();
    await call(tools.get('github_open_pr'), { title: 'Fix', body: 'v1' });
    const ctx = toolContext({ redact: (text) => text.replaceAll('sk-secret', '[REDACTED]') });
    const result = await call(
      tools.get('github_update_pr'),
      { number: 1, body: 'v2 sk-secret', state: 'closed' },
      ctx,
    );
    expect(result.text).toMatch(/^Updated pull request #1 \(body, state\); it is closed: /);
    expect(gh.pull(REPO, 1)).toMatchObject({
      title: 'Fix',
      body: 'v2 [REDACTED]',
      state: 'closed',
    });
  });

  test('another pull request, or one that does not exist, is refused', async () => {
    const { tools, gh } = setup();
    const theirs = gh.openPull(REPO, { title: 'A person', head: 'feature', base: 'main' });
    const issue = gh.openIssue(REPO, { title: 'An issue' });
    const update = tools.get('github_update_pr');
    const refused = await call(update, { number: theirs, state: 'closed' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(`is not this ticket's: its head is ${REPO}:feature`);
    expect((await call(update, { number: issue, title: 'x' })).text).toBe(
      `Not updated. There is no pull request #${issue} in ${REPO}.`,
    );
    expect((await call(update, { number: 99, title: 'x' })).text).toMatch(/no pull request #99/);
    expect(gh.pull(REPO, theirs)?.state).toBe('open');
    expect(gh.requests.filter((r) => r.method === 'PATCH')).toEqual([]);
  });

  test('a change is required', async () => {
    const { tools } = setup();
    expect(await issues(tools.get('github_update_pr'), { number: 1 })).toEqual([
      'give at least one of title, body, state',
    ]);
    expect(await issues(tools.get('github_update_pr'), { number: 0, state: 'merged' })).toEqual([
      'expected a pull request number (integer ≥ 1)',
      "expected 'open' or 'closed'",
    ]);
  });
});

describe('github_search_issues', () => {
  test('searches issues of the watched repositories only', async () => {
    const { tools, gh } = setup();
    gh.openIssue(REPO, { title: 'Login crash', body: 'x'.repeat(400), labels: ['bug'] });
    gh.openIssue(REPO, { title: 'Login crash fix', pullRequest: true });
    gh.openIssue('acme/lib', { title: 'Login crash in lib' });
    gh.openIssue('acme/private', { title: 'Login crash elsewhere' });
    const result = await call(tools.get('github_search_issues'), { query: 'login crash' });
    expect(gh.requests.at(-1)?.query).toEqual({
      q: 'login crash is:issue repo:acme/app repo:acme/lib',
      per_page: '10',
    });
    const { total, items } = JSON.parse(result.text);
    expect(total).toBe(2);
    expect(items.map((i: { repo: string; title: string }) => [i.repo, i.title]).sort()).toEqual([
      ['acme/app', 'Login crash'],
      ['acme/lib', 'Login crash in lib'],
    ]);
    const own = items.find((i: { repo: string }) => i.repo === REPO);
    expect(own).toMatchObject({ number: 1, state: 'open', labels: ['bug'] });
    expect(own.preview).toBe(`${'x'.repeat(300)}… (400 chars)`);
  });

  test('pull requests with is:pr; state and limit', async () => {
    const { tools, gh } = setup();
    for (let i = 0; i < 3; i++) gh.openIssue(REPO, { title: `fix ${i}`, pullRequest: true });
    const result = await call(tools.get('github_search_issues'), {
      query: 'fix is:pr',
      state: 'open',
      limit: 2,
    });
    expect(gh.requests.at(-1)?.query.q).toBe('fix is:pr is:open repo:acme/app repo:acme/lib');
    expect(JSON.parse(result.text)).toMatchObject({ total: 3, shown: 2 });
    expect(JSON.parse(result.text).items[0]).toMatchObject({ pullRequest: true });
  });

  test('a query may not widen its scope', async () => {
    const { tools } = setup();
    const search = tools.get('github_search_issues');
    for (const query of [
      'repo:acme/private crash',
      'crash org:acme',
      'crash OR user:someone',
      'crash (owner:acme)',
      'crash -repo:acme/app',
      'REPO:acme/private',
    ]) {
      expect(await issues(search, { query }), query).toEqual([
        'leave out repo:, org: and user:; the search covers the watched repositories',
      ]);
    }
    expect(await issues(search, { query: 'crash in:title label:bug repository' })).toEqual([]);
    expect(await issues(search, { query: 'x', limit: 31 })).toEqual([
      'expected an integer from 1 to 30',
    ]);
  });
});
