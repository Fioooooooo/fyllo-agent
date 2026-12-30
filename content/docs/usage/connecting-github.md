# Connecting GitHub

`@fyllo-agent/source-github` turns activity on GitHub issues into Triggers and posts the agent's messages as issue comments. This guide sets it up, explains what reaches your playbooks, and ends with an example bug-fix playbook to copy.

> **Status:** issues, and the GitHub tools a worker uses to push its branch and open its pull request. The Source doesn't read pull requests, reviews or CI checks yet.

## 1. Give the agent its own GitHub identity

The Source drops everything its own identity does on GitHub, so it never reacts to its own comments. **Don't run it with your personal token:** your own issues and comments would be dropped as the agent's.

Create a bot account: a separate GitHub user with access to the repositories. Create a fine-grained personal access token for it with **Issues: read and write** (for [the GitHub tools](#the-github-tools) also **Contents** and **Pull requests: read and write**). Pass it as the `token` option. The agent's comments appear as the bot account.

## 2. Install and configure

Use a TypeScript project with ES modules. Follow [Choosing a model](choosing-a-model.md) to install the model packages, save `src/runtime.ts` and set its environment variables. Set `GITHUB_BOT_TOKEN` and copy [the Playbook below](#example-a-bug-fix-playbook) to `playbooks/bugfix.ts`. Replace `acme/app` with your repository and set the allowlist to your GitHub logins.

Set `E2B_API_KEY` and `E2B_TEMPLATE` for an [E2B template with Git and HTTPS egress](reference/sandbox-e2b.md#credentials). Set a Git author and committer in the template. This application uses `main` as the base. Read [the deployment constraints](production.md#before-starting) before starting it.

```bash
pnpm add @fyllo-agent/core @fyllo-agent/source-github @fyllo-agent/workspace-git @fyllo-agent/sandbox-e2b @fyllo-agent/store-sqlite
mkdir -p data
```

```ts
// main.ts
import { allowlistGate, createFyllo, withSandbox } from '@fyllo-agent/core';
import { githubSource } from '@fyllo-agent/source-github';
import { sqliteStore } from '@fyllo-agent/store-sqlite';
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import bugfix from './playbooks/bugfix.js';
import { pullRequestTools } from './src/pull-request.js';
import { createRuntime } from './src/runtime.js';

const repo = 'acme/app';
const github = githubSource({
  id: 'github',                              // prefix of Trigger ids and threads: 'github:owner/repo#12'
  repos: [repo],
  token: process.env.GITHUB_BOT_TOKEN ?? '',
  agent: { mentions: ['@fyllo'] },           // optional: handles that address the agent
});

const url = `https://github.com/${repo}.git`;
const git = gitWorkspace({
  async resolve() {
    const auth = await github.gitCredentials(url);
    if (!auth) throw new Error('Expected a watched repository');
    return { repositories: { app: { url, credentials: { type: 'https', ...auth } } } };
  },
});
const backend = e2bSandbox({
  apiKey: process.env.E2B_API_KEY!, template: process.env.E2B_TEMPLATE!, credentials: ['https'],
});
const provider = withSandbox(backend, git, { kind: 'git' });

const fyllo = createFyllo({
  store: sqliteStore({ path: 'data/fyllo.db' }),
  runtime: createRuntime(),
  secrets: {
    GITHUB_BOT_TOKEN: process.env.GITHUB_BOT_TOKEN ?? '',
    MODEL_API_KEY: process.env.MODEL_API_KEY ?? '',
  },
  sources: [github],
  gate: allowlistGate({ github: { humans: ['alice', 'bob'] } }),   // GitHub logins
  playbooks: [bugfix],
  workspaces: [{
    ...provider,
    async prepare(ticket, signal) {
      const handle = await provider.prepare(ticket, signal);
      return { ...handle, describe: `${handle.describe}\nClone main and push to fyllo/${ticket.shortName}.` };
    },
  }],
  tools: pullRequestTools(github, url),
});
await fyllo.start();
```

Save this file alongside `src/runtime.ts`. The application provides GitHub's PR target. It registers only `github_open_pr` because `workspace_git` handles the push.

```ts
// src/pull-request.ts
import type { GitHubSource } from '@fyllo-agent/source-github';

export function pullRequestTools(github: GitHubSource, url: string, repoOf?: (url: string) => string | undefined) {
  return github.tools({
    repoOf,
    workspace: {
      repositoryName(name = 'app') {
        if (name !== 'app') throw new Error('Unknown repository');
        return name;
      },
      async checkout(ticket) {
        return { url, base: 'main', branch: `fyllo/${ticket.shortName}` };
      },
      async push() {
        throw new Error('Use workspace_git to push.');
      },
    },
  }).filter(tool => tool.name === 'github_open_pr');
}
```

**Repository selection:** this example watches one repository. If the Source watches several, match each Playbook to the intended repository, or select a [named repository](reference/workspace-git.md#on-demand-checkouts) and give the PR tool the corresponding target.

Options of `githubSource`:

| Option | Default | Meaning |
|---|---|---|
| `id` | `'github'` | The Source id. Use different ids for different GitHub organizations or credentials. |
| `repos` | required | `owner/repo` names to watch |
| `token` | required | The bot account's token |
| `agent.login` | the token's user | The agent's identity, when you want to name it |
| `agent.mentions` | `['@<login>']` | Handles that address the agent |
| `pollIntervalMs` | `60000` | How often to poll |
| `fetch`, `clock` | global `fetch`, system clock | For tests |

`start()` fails when the credentials are wrong (for example `GitHub 401: Bad credentials`); a network failure only delays the first poll.

### Giving a git workspace the agent's credentials

Call `github.gitCredentials(url)` in `resolve`. Only HTTPS clone URLs for watched GitHub repositories receive the token. `workspace_git` asks the backend for a binding on each remote command. On E2B the Sandbox receives a placeholder for the authorization header. Use a token whose full permissions are safe for the Sandbox. See [isolation](reference/workspace-git.md#isolation).

For pushing, the token needs **Contents: read and write** on the repository; fetching needs read.

## 3. What reaches your playbooks

On its first start the Source records the time per repository. Nothing created before it ever becomes a Trigger, so starting the agent on an old repository doesn't replay its history. After that, it polls every `pollIntervalMs` and keeps its cursor in the store, so a restart picks up what happened while it was down.

| `trigger.kind` | When | `trigger.text` | Extra `trigger.data` |
|---|---|---|---|
| `issue.opened` | An issue was created | title, blank line, body | |
| `issue.comment` | A comment was added | the comment | `comment` (id), `url` (the comment's) |
| `issue.labeled` / `issue.unlabeled` | A label was added or removed, including labels chosen when the issue was created | `labeled bug` | `label` |
| `issue.closed` / `issue.reopened` | The issue was closed or reopened | `closed` | `stateReason` when GitHub gives one |

Every Trigger also has:

- `data`: `{ repo: 'owner/repo', number, title, url, state: 'open' | 'closed', labels: string[], author }`. `labels` are the issue's labels when the Source fetched it, so an `issue.opened` may already list labels whose `issue.labeled` Triggers follow it. To react to a label, match `issue.labeled` and `data.label`.
- `title`: the issue's title, on every kind. A ticket takes it as its title, so a ticket started by `issue.labeled` is called "Login fails" (branch `fyllo/bugfix-login-fails-<id>`), not "labeled bug".
- `threads: ['<id>:owner/repo#12']`, so everything on one issue is one Thread, and `replyTo: [{ source: '<id>', target: 'owner/repo#12' }]`.
- `actor: { id: login, kind: 'human' | 'bot', name: login }`. List logins in `allowlistGate`.
- `addressed: 'mention'` when the text mentions one of `agent.mentions`, otherwise `null`.

There is no `issue.edited`: GitHub records no event when an issue's body is edited. Pull requests are skipped.

**What workers can read.** The Source implements `read`, so the worker's card shows, for each issue thread, a `source` pointer such as `source/github/owner/repo#12`. Through it a worker reads the issue as GitHub holds it now, which can differ from its Triggers: an edited body, comments from before the Source's first start, edited comments.

| `resource` | Returns |
|---|---|
| `source/<id>/owner/repo#12` | A JSON header (number, title, state, `stateReason`, `pullRequest`, labels, assignees, author, created, updated, comments, url, and the pointer to the comments), a blank line, the body |
| `source/<id>/owner/repo#12/comments` | Every comment in time order, 20 per page, the latest page first: `{ offset, total, items: [{ id, at, from, kind, text, read }], next? }`. `kind` is `comment` or `comment (edited)`; `text` is cut at 300 characters; `read` points to the comment |
| `source/<id>/owner/repo#12/comment/<comment id>` | A JSON header (id, author, created, updated, url, the pointer to the issue), a blank line, the body |

Only issues the ticket's threads cover can be read; any other issue or comment is `not_found`, and the Source sends no request for it. The agent's own comments appear without their hidden marker. These reads use the same client as the poll: one request at a time, counted against the same rate limit.

Each message the framework sends becomes one comment with a hidden marker (`<!-- fyllo:message:<id> -->`). Before posting, the Source looks for its own comment with that marker, so a message is never posted twice, even after a crash. A deleted issue makes the message `gone`; a locked one fails without retry; rate limits and GitHub outages are retried.

## 4. Review before you switch to `auto`

Start the bug-fix playbook in `observe` mode. For inferred starts it records `would_accept` decisions instead of starting work. Explicit starts still run. Once you have a representative sample, list the proposed starts and check each one:

```ts
// scripts/review.ts
import { sqliteStore } from '@fyllo-agent/store-sqlite';

const store = sqliteStore({ path: 'data/fyllo.db' });
const decisions = await store.transaction((tx) => tx.decisions.list({ playbook: 'bugfix' }));
for (const d of decisions) {
  if (d.kind !== 'would_accept') continue;
  const trigger = await store.transaction((tx) => tx.triggers.get(d.triggers[0]!));
  console.log(d.at.toISOString(), d.kind, trigger?.data?.url, trigger?.data?.title, '-', d.reason);
}
await store.close();
```

Run this against the same database, from the project directory. In a running application use `fyllo.decisions({ playbook: 'bugfix' })` and `fyllo.trigger(id)`. An `ignore` Decision has no Playbook id. To inspect misses, call `fyllo.decisions()` **without** a filter, then look up the Trigger and check its Source and repository. For an event with no Decision, [inspect its disposition](reference/core.md#diagnosing-a-trigger).

## The GitHub tools

`github.tools({ workspace })` returns two host tools that act on the ticket's git workspace and its pull request, with the Source's client and identity:

| Tool | Risk | Arguments | Does |
|---|---|---|---|
| `github_push_branch` | `draft` | `repository?` | Pushes the ticket's branch (`fyllo/<shortName>`), fast-forward only. Returns the commit and a compare link. A refused push (nothing committed, the branch changed on GitHub) is a tool error with the reason. |
| `github_open_pr` | `draft` | `repository?`, `title`, `body`, `base?`, `draft?` | Opens a pull request from the ticket's branch into `base` (default: the branch the checkout started from). If one from that branch is already open, returns it, so a repeated call opens nothing twice. GitHub's validation errors (`No commits between …`) come back as tool errors. |

Both tools take the application's [GitHubToolsWorkspace](reference/source-github.md). It selects the repository, base and branch. The repository URL must map to one the Source watches. Use `repoOf` for a local test URL. Titles and bodies pass through the framework's redaction before they reach GitHub.

`gitWorkspace` is a Sandboxed Workspace, not a `GitHubToolsWorkspace`. In the [example](#2-install-and-configure) the application supplies just one target and exposes the PR tool. Register `github_push_branch` only if the application implements its own `push`.

There is no tool to comment on an issue: the worker's messages go through `report` and the playbook's `communication`, where the framework checks, redacts and records them. The pull request the agent opens doesn't become a thread of the ticket yet; the worker reports its number.

## Example: a bug-fix playbook

Copy it into `playbooks/bugfix.ts` and change it to fit your team. Fyllo doesn't ship it as a package: the labels, stages and instructions are your policy.

```ts
// playbooks/bugfix.ts
import { definePlaybook } from '@fyllo-agent/core';

/** The label that marks an issue as a bug report. */
const BUG_LABEL = 'bug';

export default definePlaybook({
  id: 'bugfix',
  version: 1,
  description: 'Reproduce a reported bug and open a pull request that fixes it',

  // The `bug` label starts work. GitHub records an `issue.labeled` event also for labels chosen
  // when the issue is created, so this one rule covers new and relabelled issues, each once.
  // A person mentioning the agent on an issue is a candidate.
  match(trigger, admission) {
    if (trigger.kind === 'issue.labeled' && trigger.data?.label === BUG_LABEL) return 'start';
    if (
      trigger.kind === 'issue.comment' &&
      trigger.addressed === 'mention' &&
      admission.strength === 'explicit'
    ) {
      return 'candidate';
    }
    return 'no';
  },
  mode: 'observe', // record would_accept decisions; switch to 'auto' once you agree with them
  priority: 'normal',

  instructions: [
    'Read the issue and its comments. Restate the expected and the actual behaviour.',
    'If it repeats an earlier issue, report `duplicate` with `duplicate_of`.',
    'Use workspace_git to clone the requested branch. Use workspace_exec in the checkout.',
    'Reproduce the bug with the smallest failing test, or a script if a test is impractical.',
    'If the expected behaviour is unclear, report `blocked` at `needs_decision` with one question.',
    'Fix the root cause, keep the change focused, and run the failing test and the related suite.',
    'Commit, push HEAD to the requested branch with workspace_git, and open a pull request with github_open_pr that says',
    '"Fixes #<issue>" and states the cause, the fix and the evidence. Report `ready` at `pr_open`.',
    'Never merge, and never touch unrelated code.',
  ].join('\n'),

  workspace: 'git', // brings the workspace_* tools
  tools: ['github_open_pr'],

  initialStage: 'triage',
  stages: {
    triage: {
      description: 'Understand the report; check for duplicates',
      next: ['reproduced', 'not_reproducible', 'duplicate', 'needs_decision'],
    },
    reproduced: {
      description: 'Bug reproduced with a failing test or script',
      next: ['fixed', 'needs_decision'],
      evidence: ['repro_steps', 'repro_output'],
    },
    fixed: {
      description: 'Fix implemented; the reproduction passes; the suite is green',
      next: ['pr_open'],
      evidence: ['test_output'],
    },
    pr_open: { description: 'Pull request open for review', next: ['done'] },
    done: { description: 'Pull request merged', next: [], terminal: 'done' },
    needs_decision: {
      description: 'The behaviour is ambiguous or the fix needs a product decision',
      next: ['reproduced', 'fixed', 'not_reproducible'],
    },
    not_reproducible: {
      description: 'Could not reproduce after a reasonable attempt',
      next: [],
      terminal: 'dropped',
      evidence: ['attempts'],
    },
    duplicate: {
      description: 'Same as an existing issue',
      next: [],
      terminal: 'dropped',
      evidence: ['duplicate_of'],
    },
  },

  communication: { ack: 'none', progress: 'none', maxWords: 100 },
});
```

Notes:

- Start on the label event, not on `issue.opened`. GitHub records an `issue.labeled` event also for labels chosen when the issue is created (from the web form and from the API), so `issue.labeled` alone covers new and relabelled issues, each exactly once. Matching `issue.opened` with `data.labels` as well would count every new labelled issue twice.
- A labelled issue is `start`: with `mode: 'observe'` and a listed human who didn't address the agent (`inferred`), it becomes a `would_accept` decision. An explicit admission bypasses `observe` only when there is a single `start`.
- A comment that mentions the agent is a `candidate`: the router decides. Its disposition shows `routing` until the decision arrives.
- `pr_open → done` is reported by the worker for now. The GitHub Source does not emit PR merge Triggers, so [`endOn`](writing-a-playbook.md#ending-and-resuming-a-ticket) cannot detect a merge here.
- `workspace: 'git'` brings `workspace_git` and `workspace_exec`. Give this Playbook `github_open_pr` as shown in step 2.

## Testing without GitHub

`@fyllo-agent/source-github/testing` has `fakeGitHub()`, an in-memory GitHub REST API. Pass its `fetch` to `githubSource`, change issues through it, and call `source.sync()` to poll at once:

```ts
import { githubSource } from '@fyllo-agent/source-github';
import { fakeGitHub } from '@fyllo-agent/source-github/testing';

const gh = fakeGitHub();                                    // accepts the token 'test-token'
const github = githubSource({
  repos: ['acme/app'],
  token: 'test-token',
  fetch: gh.fetch,
  pollIntervalMs: 3_600_000,                                 // the test polls with sync()
});
// … createFyllo({ sources: [github], … }) and fyllo.start(): only later activity counts
gh.openIssue('acme/app', { title: 'Login fails', labels: ['bug'], author: 'alice' });
gh.comment('acme/app', 1, 'bob', '@fyllo-bot please look');
await github.sync();
await fyllo.settle();
expect((await fyllo.decisions()).filter((d) => d.kind === 'would_accept')).toHaveLength(1);
```

The fake also serves pull requests for the tools: `gh.pull(repo, number)` shows one, `gh.openPull(…)` opens one as a person, and `fakeGitHub({ checkPull })` refuses a new pull request with GitHub's message (for example after checking a local repository for the branch). See the [reference](reference/source-github.md) for the fake's full API.

## GitHub as a code host only

If another Source supplies the issues, leave GitHub out of `createFyllo({ sources })`. Without `start()` there is no polling or identity request. Keep `repos` for credentials and tool targets:

```ts
import { githubSource } from '@fyllo-agent/source-github';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const github = githubSource({ repos: ['acme/orders', 'acme/payments'], token: process.env.GITHUB_TOKEN! });
const git = gitWorkspace({
  async resolve() {
    async function repository(name: string) {
      const url = `https://github.com/acme/${name}.git`;
      const auth = await github.gitCredentials(url);
      if (!auth) throw new Error('Expected a watched repository');
      return { url, credentials: { type: 'https' as const, ...auth } };
    }
    return { repositories: { orders: await repository('orders'), payments: await repository('payments') } };
  },
});
```

Wrap `git` with a backend that supports HTTPS credentials. Use `workspace_git({ action: 'clone', repository: 'payments' })` and `workspace_exec` with `cwd: 'payments'`. After committing, push to the Playbook's target with `workspace_git`. To open a PR, supply the matching target as in step 2.
