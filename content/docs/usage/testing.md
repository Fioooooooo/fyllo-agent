# Testing your application

Fyllo applications are tested without a model and without tokens. `@fyllo-agent/testing` gives you an in-memory store, a **fake runtime** that plays scripted Router and Worker turns, and a CLI Source to type into. Your playbooks, Gate and Sources run for real; only the model is scripted.

```bash
pnpm add @fyllo-agent/core
pnpm add -D @fyllo-agent/testing vitest@^5
```

## A complete scenario test

This test uses the toy `echoPlaybook` that ships with the package. Replace it with your own playbook; the structure stays the same.

```ts
// echo.test.ts
import { activityOf } from '@fyllo-agent/core';
import { createHarness, echoPlaybook, type Step, type TurnView } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';

// Turn 1: the worker receives the assignment card (JSON) and reports.
function echoTurn(view: TurnView): Step[] {
  const card = JSON.parse(view.messages[0]!.text);
  const text = card.trigger.text.replace(/^!echo\s*/, '');
  return [
    {
      tool: 'report',
      args: {
        state: 'ready',
        stage: 'echoed',
        summary: 'Echoed the text',
        evidence: [{ name: 'echo_text', kind: 'text', value: text }],
        message: text,
      },
    },
  ];
}

// Turn 2: the person's reply arrives as an Input; finish.
const finishTurn: Step[] = [
  { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Person replied' } },
];

test('echo: request, reply, done', async () => {
  const h = await createHarness({
    playbooks: [echoPlaybook],
    scripts: [[echoTurn, finishTurn]],   // one script per session, in the order they open
  });

  await h.say('!echo hello');            // types on the CLI and waits until everything settles
  expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
  const ticket = h.store.snapshot().tickets[0]!;
  expect(ticket.stage).toBe('echoed');
  expect(activityOf(ticket)).toBe('needs_person/review');

  await h.say('thanks');                 // same thread: delivered to the ticket's worker
  expect(h.store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'done' });

  expect(h.runtime.unscripted()).toEqual([]);   // the worker never ran out of script
  expect(h.runtime.scriptErrors()).toEqual([]); // no scripted turn threw
  await h.stop();
});
```

## How the pieces fit

| Piece | What it does |
|---|---|
| `createHarness` | Starts a real engine (`createFyllo`) with `memoryStore()`, `fakeRuntime()` and `cliSource()`, a manual clock and ids `id-1`, `id-2`, … The CLI person is `me`, an allowlisted human. |
| `h.say(text, overrides?)` | One CLI line → a `message` Trigger on thread `cli:main` (or `cli:<topic>` for `#topic text`), addressed to the agent. Waits until the engine and the fake runtime are quiet. Override any Trigger field, e.g. `{ addressed: null }` for an unaddressed message. |
| Scripts | Each session plays one script: a list of turns. A turn is a list of steps (`{ tool, args }` or `{ text }`), or a function `(view) => Step[]` that sees the messages received (`view.messages`), the session spec and earlier turns. |
| Tool calls | Go through the session's guard and the framework's real tool bindings, so a refused report is refused exactly as in production. Results are in `h.runtime.session(key).turns[i].calls`. |
| Assertions | `h.store.snapshot()` (triggers, threads, tickets, decisions, dispositions, tool calls, effects), `h.cli.sent` (messages to people), `h.events` (DomainEvents), `activityOf(ticket)`. |

If the first Trigger needs [routing](reference/core/engine.md#routing), the first script is the Router's. Script a `route` call with the card's `trigger.id`; on accept, the next script is the new Worker's.

What a worker receives:

- **Turn 1** starts with the assignment card, a JSON string: `{ ticket: { id, title, playbook, stage }, trigger: { id, kind, actor, text, data }, evidence: [...] }`.
- **Later Inputs** are JSON strings: `{ input: { id, kind, trigger, from, text } }`. Several Inputs can arrive in one turn.

Tool results look like `Report accepted. Stage: echoed. Ticket: open.` or `Report refused: cannot move from stage 'received' to 'done'. Allowed next stages: echoed, gave_up.`

## What to test

- **Matching:** that the events you expect start work, that others don't, and that inferred work in `observe` mode becomes a `would_accept` decision (`h.store.snapshot().decisions`).
- **Authority:** pass `allow: { humans: ['someone-else'] }` (or your own `gate`) and check that the request is ignored with the gate's reason.
- **Stages:** script a report that skips a stage or lacks evidence, and check the refusal text in the turn's `calls`.
- **Messages:** check `h.cli.sent`: which messages people get, on which channel, cut to `maxWords`.
- **Follow-ups:** use `#topic` lines to run tickets on separate threads and check that a reply reaches only its own ticket.

## A playbook with a git workspace and GitHub

Install Git and the adapters below, and copy [the PR helper](connecting-github.md#2-install-and-configure) into `src/pull-request.ts` and [the bug-fix Playbook](connecting-github.md#example-a-bug-fix-playbook) into `playbooks/bugfix.ts`. Run `pnpm exec vitest run bugfix.test.ts` after saving the test.

```bash
pnpm add @fyllo-agent/source-github @fyllo-agent/sandbox-local @fyllo-agent/workspace-git
```

`createHarness` covers matching, stages and messages. To test a playbook that changes code and opens pull requests, run the real pieces around a scripted model: the GitHub Source on `fakeGitHub()`, a `gitWorkspace` on a local bare repository, and `github_open_pr`. `loopRuntime` with `scriptedModel` drives the worker through the real tools, so every step runs as in production except the model and GitHub's servers.

```ts
// bugfix.test.ts
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowlistGate, createFyllo, loopRuntime, withSandbox } from '@fyllo-agent/core';
import { githubSource } from '@fyllo-agent/source-github';
import { fakeGitHub } from '@fyllo-agent/source-github/testing';
import { memoryStore, type ModelStep, scriptedModel } from '@fyllo-agent/testing';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { expect, test } from 'vitest';
import bugfix from './playbooks/bugfix.js';
import { pullRequestTools } from './src/pull-request.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
  }).trim();
const call = (name: string, args: Record<string, unknown>): ModelStep => ({ toolCalls: [{ name, args }] });

test('a labelled issue becomes a pull request', async ({ onTestFinished }) => {
  // The repository GitHub would hold: a bare repository with the bug.
  const dir = mkdtempSync(join(tmpdir(), 'bugfix-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const seed = join(dir, 'seed');
  git(dir, 'init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, 'greet.js'), 'export const greet = (n) => `Helo, ${n}!`;\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'initial');
  const remote = join(dir, 'remote.git');
  git(dir, 'clone', '--bare', '-q', seed, remote);

  let ms = Date.parse('2026-12-07T09:00:00Z');
  const clock = () => new Date(ms);
  const gh = fakeGitHub({
    clock,
    // Refuse a pull request as GitHub would: the head must exist and have new commits.
    checkPull: (_repo, head, base) => {
      try {
        return git(remote, 'rev-list', '--count', `${base}..${head}`) === '0' ? `No commits between ${base} and ${head}` : undefined;
      } catch {
        return `head ${head} does not exist`;
      }
    },
  });
  const github = githubSource({
    repos: ['acme/app'],
    token: 'test-token',
    fetch: gh.fetch,
    clock,
    pollIntervalMs: 3_600_000,   // the test polls with sync()
  });
  const ws = gitWorkspace({ resolve: () => ({ repositories: { app: { url: remote } } }) });
  const store = memoryStore();

  const model = scriptedModel([
    call('workspace_git', { action: 'clone', from: { branch: 'main' } }),
    call('workspace_exec', { cwd: 'app', command: "sed 's/Helo,/Hello,/' greet.js > edited && mv edited greet.js" }),
    call('workspace_exec', { cwd: 'app', command: 'git -c user.name=T -c user.email=t@example.com commit -qam "Fix the greeting"' }),
    () => call('workspace_git', { action: 'push', to: { branch: `fyllo/${store.snapshot().tickets[0]?.shortName}` } }),
    call('github_open_pr', { title: 'Fix the greeting', body: 'Fixes #1.' }),
    { text: 'Opened the pull request.' },
  ]);
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const fyllo = createFyllo({
    store,
    runtime,
    sources: [github],
    gate: allowlistGate({ github: { humans: ['qa1'] } }),
    playbooks: [{ ...bugfix, mode: 'auto' }],
    workspaces: [
      withSandbox(localSandbox({ root: join(dir, 'sandboxes') }), ws, { kind: 'git' }),
    ],
    // The checkout's URL is a local path: name the watched repository it stands for.
    tools: pullRequestTools(github, remote, (url) => url === remote ? 'acme/app' : undefined),
    clock,
  });
  await fyllo.start();
  ms += 60_000;   // issues created after the Source's first start become Triggers
  gh.openIssue('acme/app', { title: 'Greeting is misspelled', labels: ['bug'], author: 'qa1' });
  await github.sync();
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.stop();

  expect(gh.pull('acme/app', 2)).toMatchObject({ title: 'Fix the greeting', base: { ref: 'main' } });
  expect(git(remote, 'show', `${gh.pull('acme/app', 2)?.head.ref}:greet.js`)).toContain('Hello,');
});
```

- **Comments while the worker works:** in a step function, change GitHub and call `await github.sync()`; the next request the model gets carries the comment as an Input.
- **What the model saw:** `model.requests[i].messages` holds the card, the Inputs and every tool result; `model.requests[i].system` the system prompt with the `# Workspace` section.
- **Messages to people:** `gh.comments(repo, number)` shows them, each ending in the Source's hidden marker (`<!-- fyllo:message:<id> -->`).
- **No Docker needed:** the worker's commands run on the test machine, in the checkout, with a clean environment.

## Sandbox contracts

When writing a backend or a Sandboxed Workspace, run the [Sandbox contract suites](reference/testing.md#sandbox-suites) in Vitest.
