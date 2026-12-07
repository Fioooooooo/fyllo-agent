// The GitHub tools in a running framework (design 06, walkthrough): an issue starts a ticket, the
// worker commits in its git workspace, pushes the ticket's branch and opens a pull request. A
// real git workspace on a local bare repository stands for GitHub's; the fake GitHub API checks
// the pull request's branches against it. The real loop with a scripted model; no tokens.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type Playbook,
} from '@fyllo-agent/core';
import { type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { afterEach, expect, test } from 'vitest';
import { githubSource } from './github-source.js';
import { fakeGitHub } from './testing/index.js';

const REPO = 'acme/app';
const SECRET = 'sk-live-0123456789abcdef';
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Tester',
  GIT_AUTHOR_EMAIL: 'tester@example.com',
  GIT_COMMITTER_NAME: 'Tester',
  GIT_COMMITTER_EMAIL: 'tester@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: 'pipe' }).trim();

const fixer: Playbook = {
  id: 'fixer',
  version: 1,
  description: 'Fix a reported bug and open a pull request',
  match: (t) => (t.kind === 'issue.opened' ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Fix the bug, commit, push the branch, open a pull request, then report.',
  workspace: 'git',
  tools: ['github_push_branch', 'github_open_pr', 'github_update_pr', 'github_search_issues'],
  initialStage: 'fixing',
  stages: {
    fixing: { description: 'Fix it', next: ['pr_open'] },
    pr_open: { description: 'Pull request open', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A bare repository with one commit on `trunk`. */
function bareRepository(at: string): string {
  const seed = join(at, 'seed');
  git(at, 'init', '--quiet', '-b', 'trunk', seed);
  writeFileSync(join(seed, 'app.js'), 'export const greet = () => "helo";\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'initial');
  const remote = join(at, 'remote.git');
  git(at, 'clone', '--bare', '--quiet', seed, remote);
  return remote;
}

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});

test('an issue becomes a pushed branch and a pull request, through the tools', async () => {
  dir = mkdtempSync(join(tmpdir(), 'fyllo-gh-tools-'));
  const remote = bareRepository(dir);
  // Issues created after the Source's first start become Triggers.
  let ms = Date.now();
  const clock = () => new Date(ms);
  const gh = fakeGitHub({
    clock,
    // GitHub refuses a pull request whose head is missing or has nothing new.
    checkPull(_repo, head, base) {
      try {
        const ahead = git(remote, 'rev-list', '--count', `refs/heads/${base}..refs/heads/${head}`);
        return ahead === '0' ? `No commits between ${base} and ${head}` : undefined;
      } catch {
        return `head ${head} does not exist`;
      }
    },
  });
  const github = githubSource({
    repos: [REPO],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
    clock,
    pollIntervalMs: 3_600_000,
    writeIntervalMs: 0,
  });
  const ws = gitWorkspace({ root: join(dir, 'root'), repository: remote, isolation: 'none' });

  const model = scriptedModel([
    // Before anything is pushed, GitHub has no head to open a pull request from.
    call('github_open_pr', { title: 'Fix the greeting', body: 'Fixes #1' }),
    call('workspace_edit_file', { path: 'app.js', oldText: '"helo"', newText: '"hello"' }),
    call('workspace_exec', { command: 'git commit -qam "Fix the greeting"' }),
    call('github_push_branch', {}),
    call('github_open_pr', {
      title: 'Fix the greeting',
      body: `Fixes #1. The typo is gone. (Debug token: ${SECRET})`,
    }),
    call('report', { summary: 'PR open', state: 'ready', stage: 'pr_open', message: 'Done.' }),
    { text: 'Done.' },
  ]);
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const store = memoryStore();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [github],
    gate: allowlistGate({ github: { humans: ['alice'] } }),
    playbooks: [fixer],
    workspaces: [ws],
    tools: github.tools({ workspace: ws, repoOf: (url) => (url === remote ? REPO : undefined) }),
    secrets: { API_TOKEN: SECRET },
  });
  await fyllo.start();
  ms += 10_000;
  const issue = gh.openIssue(REPO, { title: 'Greeting is misspelled', author: 'alice' });
  await github.sync();
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();

  const ticket = store.snapshot().tickets[0];
  const branch = `fyllo/${ticket?.shortName}`;
  const results = (model.requests.at(-1)?.messages ?? []).flatMap((m: ModelMessage) =>
    m.role === 'tool' ? [{ tool: m.toolName, text: m.text }] : [],
  );
  expect(results.map((r) => r.tool)).toEqual([
    'github_open_pr',
    'workspace_edit_file',
    'workspace_exec',
    'github_push_branch',
    'github_open_pr',
    'report',
  ]);
  expect(results[0]?.text).toBe(
    `No pull request opened. GitHub 422: Validation Failed: head ${branch} does not exist`,
  );
  const commit = git(remote, 'rev-parse', `refs/heads/${branch}`);
  expect(git(remote, 'log', '-1', '--format=%s', commit)).toBe('Fix the greeting');
  expect(results[3]?.text).toBe(
    `Pushed ${branch} at ${commit.slice(0, 7)} to ${REPO} (new branch).\nCompare: https://api.github.test/${REPO}/compare/trunk...${encodeURIComponent(branch)}`,
  );

  const number = issue + 1;
  expect(results[4]?.text).toBe(
    `Opened pull request #${number}: https://github.test/${REPO}/pull/${number}`,
  );
  expect(gh.pull(REPO, number)).toMatchObject({
    title: 'Fix the greeting',
    // The framework's redaction covers what the tool publishes.
    body: 'Fixes #1. The typo is gone. (Debug token: [REDACTED])',
    head: { ref: branch },
    base: { ref: 'trunk' },
    user: { login: 'fyllo-bot' },
  });
  expect(ticket).toMatchObject({ outcome: 'done', stage: 'pr_open' });
});
