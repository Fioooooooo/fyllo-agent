// Acceptance: the design's 06 walkthrough from accept to `pr_open` with the guide's example
// playbook, the fake GitHub API, a scripted model and a real git workspace
// on a local bare repository that stands for GitHub's. Steps 6–9 (CI, review, `endOn`, resume)
// are not built yet. No tokens.
import { rmSync } from 'node:fs';
import {
  allowlistGate,
  createFyllo,
  loopRuntime,
  type Ticket,
  withSandbox,
} from '@fyllo-agent/core';
import type { ModelMessage, ModelRequest } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { afterEach, describe, expect, test } from 'vitest';
import { makeRemote, sh, tempDir } from '../../workspace-git/test/helpers/repos.js';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';
import bugfix from './helpers/bugfix-playbook.js';
import { pullRequestTools } from './helpers/pull-request.js';

const REPO = 'acme/app';
const git = (cwd: string, ...args: string[]) => sh('git', args, cwd).trim();

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** The app with the bug: a misspelled greeting, and a test that catches it. */
function appRepository(): string {
  const dir = tempDir('walkthrough');
  dirs.push(dir);
  return makeRemote(
    dir,
    {
      // The app's own template string, written as plain text.
      'greet.js': `export const greet = (name) => \`Helo, \${name}!\`;\n`,
      'test.sh':
        'grep -q "Hello, " greet.js && echo "PASS greet" || { echo "FAIL greet: expected Hello"; exit 1; }\n',
    },
    'main',
  );
}

const call = (name: string, args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name, args }],
});

/** The tool results the model saw, in order. */
function toolResults(
  request: Omit<ModelRequest, 'signal'> | undefined,
): { tool: string; text: string }[] {
  return (request?.messages ?? []).flatMap((m: ModelMessage) =>
    m.role === 'tool' ? [{ tool: m.toolName, text: m.text }] : [],
  );
}

/** A comment's body without the Source's hidden marker. */
const shown = (body: string | undefined) =>
  (body ?? '').replace(/\n\n<!-- fyllo:message:\w+ -->$/, '');

/**
 * The application of the guide: the example playbook in `auto` mode, the GitHub Source, a git
 * workspace and `github_open_pr`. `steps` script the worker.
 */
async function run(options: {
  steps: (h: { branch(): string; comment(text: string): Promise<void> }) => ModelStep[];
  issue: { title: string; body?: string };
}) {
  const remote = appRepository();
  let ms = Date.parse('2026-12-07T09:00:00Z');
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
    token: 'test-token',
    fetch: gh.fetch,
    clock,
    pollIntervalMs: 3_600_000,
    agent: { mentions: ['@fyllo'] },
  });
  const dir = tempDir('walkthrough-root');
  dirs.push(dir);
  const ws = gitWorkspace({ resolve: () => ({ repositories: { app: { url: remote } } }) });
  let number = 0;
  const model = scriptedModel(
    options.steps({
      branch: () => `fyllo/${store.snapshot().tickets[0]?.shortName}`,
      async comment(text) {
        ms += 60_000;
        gh.comment(REPO, number, 'qa1', text);
        await github.sync();
      },
    }),
  );
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const store = memoryStore();
  const fyllo = createFyllo({
    store,
    runtime,
    sources: [github],
    gate: allowlistGate({ github: { humans: ['qa1', 'lead1'] } }),
    playbooks: [{ ...bugfix, mode: 'auto' }],
    workspaces: [withSandbox(localSandbox({ root: dir }), ws, { kind: 'git' })],
    tools: pullRequestTools(github, 'app', remote, 'main', REPO),
    clock,
  });
  await fyllo.start();
  ms += 60_000;
  number = gh.openIssue(REPO, { ...options.issue, labels: ['bug'], author: 'qa1' });
  await github.sync();
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { gh, model, remote, ticket, branch: `fyllo/${ticket.shortName}` };
}

describe('the 06 walkthrough, accept to pr_open', () => {
  test('a labelled issue becomes a reproduced bug, a fix on the ticket branch and a pull request', async () => {
    let card = '';
    let system = '';
    let steered = '';
    const r = await run({
      issue: { title: 'Greeting is misspelled', body: 'greet("Ann") says "Helo, Ann!".' },
      steps: (h) => [
        // 2. The card points to the issue on GitHub; the workspace is described.
        (request) => {
          card = request.messages[0]?.text ?? '';
          system = JSON.stringify(request.system);
          return call('read', { resource: JSON.parse(card).threads[0].source });
        },
        call('workspace_git', { action: 'clone' }),
        call('workspace_exec', { cwd: 'app', command: 'sh test.sh' }),
        // 3. Reproduced: a stage with evidence, no message.
        call('report', {
          state: 'progress',
          stage: 'reproduced',
          summary: 'The test fails on the misspelled greeting',
          evidence: [
            { name: 'repro_steps', kind: 'text', value: 'sh test.sh' },
            { name: 'repro_output', kind: 'log', value: 'FAIL greet: expected Hello' },
          ],
        }),
        // 4. The tester comments while the worker works: it reaches the running session.
        async () => {
          await h.comment('also happens on Firefox');
          return call('workspace_exec', {
            cwd: 'app',
            command: "sed 's/Helo,/Hello,/' greet.js > edited && mv edited greet.js",
          });
        },
        (request) => {
          steered = JSON.stringify(request.messages);
          return call('workspace_exec', {
            cwd: 'app',
            command:
              'sh test.sh && git -c user.name=Tester -c user.email=tester@example.com commit -qam "Fix the greeting"',
          });
        },
        // Before the push, GitHub has no head to open a pull request from.
        call('github_open_pr', { title: 'Fix the misspelled greeting', body: 'Fixes #1.' }),
        // 5. Push, open the pull request, report ready at pr_open.
        () => call('workspace_git', { action: 'push', to: { branch: h.branch() } }),
        call('github_open_pr', {
          title: 'Fix the misspelled greeting',
          body: 'Fixes #1.\n\nCause: a typo in greet.js. Fix: "Hello". Evidence: sh test.sh passes.',
        }),
        call('report', {
          state: 'ready',
          stage: 'fixed',
          summary: 'Fixed; the test passes',
          evidence: [{ name: 'test_output', kind: 'log', value: 'PASS greet' }],
        }),
        call('report', {
          state: 'ready',
          stage: 'pr_open',
          summary: 'Pull request #2 open',
          message: 'Fixed in #2: the greeting said "Helo". The test passes.',
        }),
        { text: 'Waiting for review.' },
      ],
    });

    // 1′. Accepted from the label, with its workspace; nothing posted before the result.
    expect(r.ticket).toMatchObject({
      mandate: { playbook: 'bugfix' },
      status: 'open',
      stage: 'pr_open',
      workspace: { kind: 'git', cwd: 'repos' },
    });
    expect(JSON.parse(card).threads[0]).toMatchObject({
      thread: `github:${REPO}#1`,
      source: `source/github/${REPO}#1`,
    });
    // Named after the issue, not after the label event that started it.
    expect(r.ticket.title).toBe('Greeting is misspelled');
    expect(r.branch).toMatch(/^fyllo\/bugfix-greeting-is-misspelled-[0-9a-z]{6}$/);
    expect(system).toContain('Repositories: app');

    const results = toolResults(r.model.requests.at(-1));
    expect(results.map((x) => x.tool)).toEqual([
      'read',
      'workspace_git',
      'workspace_exec',
      'report',
      'workspace_exec',
      'workspace_exec',
      'github_open_pr',
      'workspace_git',
      'github_open_pr',
      'report',
      'report',
    ]);
    expect(JSON.parse(results[0]?.text ?? '').text).toMatch(
      /\n\ngreet\("Ann"\) says "Helo, Ann!"\.$/,
    );
    expect(results[2]?.text).toMatch(/^Exit code 1.*FAIL greet: expected Hello/s);
    expect(results[6]?.text).toBe(
      `No pull request opened. GitHub 422: Validation Failed: head ${r.branch} does not exist`,
    );

    // 3. The stages and their evidence.
    expect(r.ticket.evidence.map((e) => e.name)).toEqual([
      'repro_steps',
      'repro_output',
      'test_output',
    ]);
    // 4. The comment arrived during the turn.
    expect(steered).toContain('also happens on Firefox');

    // 5. The branch, the pull request, one message on the issue.
    const commit = git(r.remote, 'rev-parse', `refs/heads/${r.branch}`);
    expect(git(r.remote, 'log', '-1', '--format=%s', commit)).toBe('Fix the greeting');
    expect(git(r.remote, 'show', `${commit}:greet.js`)).toContain('Hello, ');
    expect(git(r.remote, 'rev-parse', 'refs/heads/main')).not.toBe(commit);
    expect(r.gh.pull(REPO, 2)).toMatchObject({
      title: 'Fix the misspelled greeting',
      state: 'open',
      head: { ref: r.branch },
      base: { ref: 'main' },
      user: { login: 'fyllo-bot' },
    });
    expect(r.gh.comments(REPO, 1).map((c) => [c.user?.login, shown(c.body)])).toEqual([
      ['qa1', 'also happens on Firefox'],
      ['fyllo-bot', 'Fixed in #2: the greeting said "Helo". The test passes.'],
    ]);
  });
});
