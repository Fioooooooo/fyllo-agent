// The GitHub host tools (design 06, "The GitHub tools", v0.27): scoped to the ticket's branch and
// the pull request from it, in a watched repository; what they publish goes through ctx.redact.
import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { describe, expect, test } from 'vitest';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';
import type { GitHubToolsWorkspace } from '../src/tools.js';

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
    token: 'test-token',
    fetch: gh.fetch,
  });
  const pushes: string[] = [];
  const workspace: GitHubToolsWorkspace = {
    repositoryName: () => 'app',
    async checkout() {
      return {
        state: 'ready',
        url: options.url ?? `https://github.com/${REPO}.git`,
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
  return { gh, tools, pushes, source, workspace };
}

/** Validates the arguments like the framework, then invokes the tool. */
async function call(
  tool: ToolDefinition | undefined,
  args: unknown,
  ctx: ToolContext = toolContext({
    workspace: {
      id: 'git',
      env: {},
      describe: '',
      sandbox: {} as import('@fyllo-agent/core/spi').Sandbox,
    },
  }),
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
    ]);
  });

  test('only offers the pull request tool when the application omits push', () => {
    const { source, workspace } = setup();
    const { repositoryName, checkout } = workspace;
    expect(source.tools({ workspace: { repositoryName, checkout } }).map((t) => t.name)).toEqual([
      'github_open_pr',
    ]);
  });

  test('a checkout from a repository the Source does not watch is refused, before any request', async () => {
    for (const url of ['https://github.com/acme/other.git', '/srv/repos/app.git']) {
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
      `Pushed ${BRANCH} at c0ffee0 to ${REPO} (new branch).\nCompare: https://github.com/${REPO}/compare/main...${encodeURIComponent(BRANCH)}`,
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

test('GitHub as a code host: scoped names, no polling or identity lookup', async () => {
  const { source, tools, gh, workspace } = setup({
    workspace: {
      repositoryName(name) {
        if (!name) throw new Error('choose app or lib');
        return name;
      },
      async checkout(_, name) {
        return {
          url: `https://github.com/acme/${name}.git`,
          branch: BRANCH,
          base: 'main',
        };
      },
    },
  });
  const push = tools.get('github_push_branch');
  const open = tools.get('github_open_pr');
  for (const [tool, args] of [
    [push, {}],
    [open, { title: 'fix', body: '' }],
  ] as const) {
    await expect(call(tool, args)).rejects.toThrow('choose app or lib');
  }
  const [other] = source.tools({ workspace, repoOf: () => 'unwatched/repo' });
  expect((await call(other, { repository: 'lib' })).text).toContain(
    'not one this GitHub Source watches',
  );
  expect((await call(push, { repository: 'lib' })).text).toContain('acme/lib');
  expect((await call(open, { repository: 'lib', title: 'fix', body: '' })).isError).toBeUndefined();
  expect(gh.pull('acme/lib', 1)?.title).toBe('fix');
  expect(await source.gitCredentials('https://github.com/acme/lib.git')).toMatchObject({
    password: 'test-token',
  });
  expect(gh.requests.map((r) => r.path)).toEqual([
    '/repos/acme/lib/pulls',
    '/repos/acme/lib/pulls',
  ]);
});
