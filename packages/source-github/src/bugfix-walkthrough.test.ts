// M3 acceptance (design 08): the 06 walkthrough from accept to `pr_open` with the guide's example
// playbook, the fake GitHub API, a scripted model and a real git workspace (`isolation: 'none'`)
// on a local bare repository that stands for GitHub's. Steps 6–9 (CI, review, `endOn`, resume)
// need M5. No tokens.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type ModelRequest,
  REDACTED,
  type Ticket,
} from '@fyllo-agent/core';
import { type ModelStep, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { afterEach, describe, expect, test } from 'vitest';
import bugfix from './__tests__/bugfix-playbook.js';
import { githubSource } from './github-source.js';
import { fakeGitHub } from './testing/index.js';

const REPO = 'acme/app';
// Built at runtime, so the repository holds no token-shaped string.
const PASTED_TOKEN = `ghp_${'a1B2'.repeat(9)}`;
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

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** The app with the bug: a misspelled greeting, and a test that catches it. */
function appRepository(): { dir: string; remote: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fyllo-walkthrough-'));
  dirs.push(dir);
  const seed = join(dir, 'seed');
  git(dir, 'init', '--quiet', '-b', 'main', seed);
  // The app's own template string, written as plain text.
  writeFileSync(join(seed, 'greet.js'), `export const greet = (name) => \`Helo, \${name}!\`;\n`);
  writeFileSync(
    join(seed, 'test.sh'),
    'grep -q "Hello, " greet.js && echo "PASS greet" || { echo "FAIL greet: expected Hello"; exit 1; }\n',
  );
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'initial');
  const remote = join(dir, 'remote.git');
  git(dir, 'clone', '--bare', '--quiet', seed, remote);
  return { dir, remote };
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

/** Everything the framework handed the model, without the model's own messages. */
function handedToModel(requests: readonly Omit<ModelRequest, 'signal'>[]): string {
  return JSON.stringify(
    requests.map((r) => ({
      system: r.system,
      context: r.context,
      messages: r.messages.filter((m) => m.role !== 'assistant'),
    })),
  );
}

/**
 * The application of the guide: the example playbook in `auto` mode, the GitHub Source, a git
 * workspace, the GitHub tools. `steps` script the worker; `before` changes GitHub first.
 */
async function run(options: {
  steps: (h: { comment(text: string): Promise<void> }) => ModelStep[];
  before?: (gh: ReturnType<typeof fakeGitHub>) => void;
  issue: { title: string; body?: string };
}) {
  const { remote } = appRepository();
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
  options.before?.(gh);
  const github = githubSource({
    repos: [REPO],
    auth: { token: 'test-token' },
    fetch: gh.fetch,
    baseUrl: gh.baseUrl,
    clock,
    pollIntervalMs: 3_600_000,
    writeIntervalMs: 0,
    agent: { mentions: ['@fyllo'] },
  });
  const dir = mkdtempSync(join(tmpdir(), 'fyllo-walkthrough-root-'));
  dirs.push(dir);
  const ws = gitWorkspace({
    root: dir,
    repository: remote,
    isolation: 'none',
    notes: 'Run the tests with `sh test.sh`.',
  });
  let number = 0;
  const model = scriptedModel(
    options.steps({
      async comment(text) {
        ms += 60_000;
        gh.comment(REPO, number, 'qa1', text);
        await github.sync();
      },
    }),
  );
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const store = memoryStore();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [github],
    gate: allowlistGate({ github: { humans: ['qa1', 'lead1'] } }),
    playbooks: [{ ...bugfix, mode: 'auto' }],
    workspaces: [ws],
    tools: github.tools({ workspace: ws, repoOf: (url) => (url === remote ? REPO : undefined) }),
    clock,
  });
  await fyllo.start();
  ms += 60_000;
  number = gh.openIssue(REPO, { ...options.issue, labels: ['bug'], author: 'qa1' });
  await github.sync();
  let checkout = '';
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    const t = store.snapshot().tickets[0];
    if (t && !checkout) checkout = ws.checkoutPath(t);
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { gh, model, remote, ticket, number, checkout, branch: `fyllo/${ticket.shortName}` };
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
        call('github_search_issues', { query: 'greeting misspelled' }),
        call('workspace_exec', { command: 'sh test.sh' }),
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
          return call('workspace_edit_file', {
            path: 'greet.js',
            oldText: 'Helo,',
            newText: 'Hello,',
          });
        },
        (request) => {
          steered = JSON.stringify(request.messages);
          return call('workspace_exec', {
            command: 'sh test.sh && git commit -qam "Fix the greeting"',
          });
        },
        // 5. Push, open the pull request, report ready at pr_open.
        call('github_push_branch', {}),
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
      workspace: { kind: 'git', cwd: r.checkout },
    });
    expect(JSON.parse(card).threads[0]).toMatchObject({
      thread: `github:${REPO}#1`,
      source: `source/github/${REPO}#1`,
    });
    // Named after the issue, not after the label event that started it.
    expect(r.ticket.title).toBe('Greeting is misspelled');
    expect(r.branch).toMatch(/^fyllo\/bugfix-greeting-is-misspelled-[0-9a-z]{6}$/);
    expect(system).toContain(`on the branch \`${r.branch}\``);
    expect(system).toContain('Run the tests with `sh test.sh`.');

    const results = toolResults(r.model.requests.at(-1));
    expect(results.map((x) => x.tool)).toEqual([
      'read',
      'github_search_issues',
      'workspace_exec',
      'report',
      'workspace_edit_file',
      'workspace_exec',
      'github_push_branch',
      'github_open_pr',
      'report',
      'report',
    ]);
    expect(JSON.parse(results[0]?.text ?? '').text).toMatch(
      /\n\ngreet\("Ann"\) says "Helo, Ann!"\.$/,
    );
    expect(JSON.parse(results[1]?.text ?? '')).toMatchObject({
      total: 1,
      items: [{ number: 1, title: 'Greeting is misspelled' }],
    });
    expect(results[2]?.text).toMatch(/^Exit code 1 after .*FAIL greet: expected Hello/s);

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

  test('a duplicate is found with the search and dropped; its checkout is destroyed', async () => {
    const r = await run({
      before: (gh) => {
        gh.openIssue(REPO, { title: 'Greeting says Helo', author: 'lead1' });
      },
      issue: { title: 'Misspelled greeting: Helo' },
      steps: () => [
        call('github_search_issues', { query: 'helo' }),
        call('report', {
          state: 'ready',
          stage: 'duplicate',
          summary: 'Same as #1',
          evidence: [
            { name: 'duplicate_of', kind: 'url', value: 'https://github.test/acme/app/issues/1' },
          ],
          message: 'This is the same bug as #1.',
        }),
        { text: 'Done.' },
      ],
    });
    const found = JSON.parse(toolResults(r.model.requests.at(-1))[0]?.text ?? '');
    expect(found.items.map((i: { number: number }) => i.number)).toEqual([r.number, 1]);
    expect(r.ticket).toMatchObject({
      status: 'ended',
      outcome: 'dropped',
      stage: 'duplicate',
      workspace: { released: { mode: 'destroy' } },
    });
    expect(git(r.remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect(r.gh.comments(REPO, r.number).map((c) => shown(c.body))).toEqual([
      'This is the same bug as #1.',
    ]);
  });
});

/** `triage` → `reproduced` → `fixed`, with the evidence each stage asks for. */
function throughStages(): ModelStep[] {
  return [
    call('report', {
      state: 'progress',
      stage: 'reproduced',
      summary: 'Reproduced',
      evidence: [
        { name: 'repro_steps', kind: 'text', value: 'sh test.sh' },
        { name: 'repro_output', kind: 'log', value: 'FAIL greet' },
      ],
    }),
    call('report', {
      state: 'ready',
      stage: 'fixed',
      summary: 'Fixed',
      evidence: [{ name: 'test_output', kind: 'log', value: 'PASS greet' }],
    }),
  ];
}

describe('constraint: a secret never reaches the model or a message (GitHub)', () => {
  test('a token pasted into an issue: redacted in the card, a read, a search, the pull request and the message', async () => {
    const body = `Steps: run greet. Debug: GITHUB_TOKEN=${PASTED_TOKEN} was set.`;
    const r = await run({
      issue: { title: 'Greeting is misspelled', body },
      steps: () => [
        (request) =>
          call('read', { resource: JSON.parse(request.messages[0]?.text ?? '').threads[0].source }),
        call('github_search_issues', { query: 'greeting' }),
        call('workspace_edit_file', { path: 'greet.js', oldText: 'Helo,', newText: 'Hello,' }),
        call('workspace_exec', { command: 'git commit -qam "Fix the greeting"' }),
        call('github_push_branch', {}),
        // A model that copies the token from somewhere the framework can't see.
        call('github_open_pr', { title: 'Fix', body: `Fixes #1. Reported with ${PASTED_TOKEN}.` }),
        ...throughStages(),
        call('report', {
          state: 'ready',
          stage: 'pr_open',
          summary: 'PR open',
          message: `Fixed in #2. Your token ${PASTED_TOKEN} is visible in the issue.`,
        }),
        { text: 'Done.' },
      ],
    });
    const results = toolResults(r.model.requests.at(-1));
    expect(results[0]?.text).toContain(`GITHUB_TOKEN=${REDACTED}`);
    expect(JSON.parse(results[1]?.text ?? '').items[0].preview).toContain(
      `GITHUB_TOKEN=${REDACTED}`,
    );
    expect(handedToModel(r.model.requests)).not.toContain(PASTED_TOKEN);
    expect(r.gh.pull(REPO, 2)?.body).toBe(`Fixes #1. Reported with ${REDACTED}.`);
    expect(r.gh.comments(REPO, 1).map((c) => shown(c.body))).toEqual([
      `Fixed in #2. Your token ${REDACTED} is visible in the issue.`,
    ]);
  });
});
