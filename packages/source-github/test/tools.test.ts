import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { describe, expect, test } from 'vitest';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';
import type { GitHubToolsWorkspace } from '../src/tools.js';

const REPO = 'acme/app';
const BRANCH = `fyllo/${TEST_TICKET.shortName}`;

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
  const workspace: GitHubToolsWorkspace = {
    repositoryName: () => 'app',
    async checkout() {
      return {
        url: options.url ?? `https://github.com/${REPO}.git`,
        base: 'main',
        branch: BRANCH,
      };
    },
    ...options.workspace,
  };
  const [open] = source.tools({ workspace });
  return { gh, open, source, workspace };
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

describe('github_open_pr', () => {
  test('is the only GitHub tool and has draft risk', () => {
    const { source, workspace } = setup();
    expect(source.tools({ workspace }).map((t) => [t.name, t.risk])).toEqual([
      ['github_open_pr', 'draft'],
    ]);
  });

  test('refuses missing and unwatched checkouts before any request', async () => {
    const args = { title: 't', body: 'b' };
    for (const url of ['https://github.com/acme/other.git', '/srv/repos/app.git']) {
      const { open, gh } = setup({ url });
      const opened = await call(open, args);
      expect(opened.isError).toBe(true);
      expect(opened.text).toMatch(/not one this GitHub Source watches/);
      expect(gh.requests).toEqual([]);
    }
    const { open, gh } = setup({ workspace: { checkout: async () => undefined } });
    expect((await call(open, args)).text).toMatch(/no git workspace checkout/);
    expect(gh.requests).toEqual([]);
  });

  test('opens the pull request from the branch to the base, redacted; a second call returns it', async () => {
    const { open, gh } = setup();
    const ctx = toolContext({ redact: (text) => text.replaceAll('sk-secret', '[REDACTED]') });
    const first = await call(
      open,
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

    const again = await call(open, { title: 'Other', body: '' }, ctx);
    expect(again).toMatchObject({ data: { number: 1, existing: true } });
    expect(again.text).toMatch(/already open/);
    expect(gh.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  test('a base and draft are passed on; a pull request from another branch does not count', async () => {
    const { open, gh } = setup();
    gh.openPull(REPO, { title: 'A person', head: 'feature', base: 'main' });
    const result = await call(open, {
      title: 'Fix',
      body: '',
      base: 'release',
      draft: true,
    });
    expect(result).toMatchObject({ data: { number: 2, existing: false } });
    expect(gh.pull(REPO, 2)).toMatchObject({ base: { ref: 'release' }, draft: true });
  });

  test("GitHub's validation message reaches the worker", async () => {
    const { open } = setup({
      checkPull: (_r, head, base) => `No commits between ${base} and ${head}`,
    });
    expect(await call(open, { title: 'Fix', body: '' })).toEqual({
      text: `No pull request opened. GitHub 422: Validation Failed: No commits between main and ${BRANCH}`,
      isError: true,
    });
  });

  test('arguments are checked', async () => {
    const { open } = setup();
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
  const { source, open, gh, workspace } = setup({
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
  const args = { title: 'fix', body: '' };
  await expect(call(open, args)).rejects.toThrow('choose app or lib');
  const [other] = source.tools({ workspace, repoOf: () => 'unwatched/repo' });
  expect((await call(other, { ...args, repository: 'lib' })).text).toContain(
    'not one this GitHub Source watches',
  );
  expect((await call(open, { ...args, repository: 'lib' })).isError).toBeUndefined();
  expect(gh.pull('acme/lib', 1)?.title).toBe('fix');
  expect(await source.gitCredentials('https://github.com/acme/lib.git')).toMatchObject({
    password: 'test-token',
  });
  expect(gh.requests.map((r) => r.path)).toEqual([
    '/repos/acme/lib/pulls',
    '/repos/acme/lib/pulls',
  ]);
});
