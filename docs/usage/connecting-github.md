# Connecting GitHub

`@fyllo-agent/source-github` turns activity on GitHub issues into Triggers and posts the agent's messages as issue comments. This guide sets it up, explains what reaches your playbooks, and ends with an example bug-fix playbook to copy.

> **Status (M3, in progress):** issues, and the GitHub tools a worker uses to push its branch, open and update its pull request, and search issues. The Source doesn't read pull requests, reviews or CI checks yet; that comes in a later milestone.

## 1. Give the agent its own GitHub identity

The Source drops everything its own identity does on GitHub, so it never reacts to its own comments. **Don't run it with your personal token:** your own issues and comments would be dropped as the agent's. Use one of:

| Identity | Setup | `auth` option |
|---|---|---|
| A GitHub App (recommended) | Create an App with repository permissions **Issues: read and write** and **Metadata: read**; for [the GitHub tools](#the-github-tools) also **Contents: read and write** and **Pull requests: read and write**. Under "Subscribe to events", tick **Issues** and **Issue comment** if you use webhooks. Install it on the repositories. Note the **Client ID**, generate a **private key** (`.pem`), and note the **installation id** (the number at the end of the installation's settings URL). | `{ app: { clientId, privateKey, installationId } }` |
| A bot account | Create a separate GitHub user, give it access to the repositories, and create a fine-grained personal access token with **Issues: read and write** for them (for the tools also **Contents** and **Pull requests: read and write**). | `{ token }` |

The agent's comments appear as `<app-slug>[bot]` or as the bot account.

## 2. Install and configure

```bash
pnpm add @fyllo-agent/core @fyllo-agent/source-github @fyllo-agent/workspace-git
```

```ts
// main.ts
import { readFileSync } from 'node:fs';
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { githubSource } from '@fyllo-agent/source-github';
import { sqliteStore } from '@fyllo-agent/store-sqlite';
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import bugfix from './playbooks/bugfix.js';

const github = githubSource({
  id: 'github',                              // prefix of Trigger ids and threads: 'github:owner/repo#12'
  repos: ['acme/app', 'acme/api'],           // one Source can watch many repositories
  auth: {
    app: {
      clientId: process.env.GITHUB_APP_CLIENT_ID!,
      privateKey: readFileSync(process.env.GITHUB_APP_KEY_FILE!, 'utf8'),
      installationId: Number(process.env.GITHUB_APP_INSTALLATION_ID),
    },
  },
  agent: { mentions: ['@fyllo'] },           // optional: handles that address the agent
  webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,   // optional: see "Webhooks"
});

// The example playbook works in a git checkout and opens pull requests: see "The GitHub tools".
const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/app.git',
  isolation: { container: { image: 'my-app-dev:latest' } },
  credentials: (url) => github.gitCredentials(url),
});

const fyllo = createFramework({
  store: sqliteStore({ path: 'data/fyllo.db' }),
  runtime,                                   // see "Choosing a model"
  sources: [github],
  gate: allowlistGate({ github: { humans: ['alice', 'bob'] } }),   // GitHub logins
  playbooks: [bugfix],
  workspaces: [git],
  tools: github.tools({ workspace: git }),
});
await fyllo.start();
```

Options of `githubSource`:

| Option | Default | Meaning |
|---|---|---|
| `id` | `'github'` | The Source id. Use different ids for different GitHub organizations or credentials. |
| `repos` | required | `owner/repo` names to watch |
| `auth` | required | `{ token }` or `{ app: { clientId or appId, privateKey, installationId } }` |
| `agent.login` | the token's user, or the App's bot user | The agent's identity, when you want to name it |
| `agent.mentions` | `['@<login without [bot]>']` | Handles that address the agent. People can't type an App's bot login, so give the App a short handle here. |
| `pollIntervalMs` | `60000` | How often to poll |
| `backfillSince` | none | On the very first start, also take activity from this date on |
| `webhookSecret` | none | Enables `webhook()` |
| `baseUrl` | `'https://api.github.com'` | GitHub Enterprise Server: `'https://<host>/api/v3'` |
| `fetch`, `clock` | global `fetch`, system clock | For tests |
| `writeIntervalMs` | `1000` | Minimum time between two comments (GitHub's advice) |

`start()` fails when the credentials are wrong (for example `GitHub 401: Bad credentials`); a network failure only delays the first poll.

### Giving a git workspace the agent's credentials

A `gitWorkspace` from `@fyllo-agent/workspace-git` fetches the repository into a host-side mirror and pushes tickets' branches from there. Give it the Source's credentials, so it uses the agent's own identity and nothing is stored on disk:

```ts
import { githubSource } from '@fyllo-agent/source-github';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const github = githubSource({ repos: ['acme/shop'], auth: { token: process.env.FYLLO_GITHUB_TOKEN ?? '' } });
const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/shop.git',
  isolation: { container: { image: 'my-app-dev:latest' } },
  credentials: (url) => github.gitCredentials(url),   // only for the watched repositories
});
```

For pushing, the token or the App needs **Contents: read and write** on the repository; fetching needs read.

## 3. What reaches your playbooks

On its first start the Source records the time (or `backfillSince`) per repository. Nothing created before it ever becomes a Trigger, so starting the agent on an old repository doesn't replay its history. After that, it polls every `pollIntervalMs` and keeps its cursor in the store, so a restart picks up what happened while it was down.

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

## 4. Webhooks (optional)

Polling alone is complete; webhooks only make the agent react within seconds instead of within `pollIntervalMs`. A delivery doesn't become a Trigger by itself. It makes the Source sync that one issue at once, so a Trigger has the same id however it was found.

The framework doesn't run an HTTP server yet. Mount `github.webhook()` on yours:

```ts
import { createServer } from 'node:http';

createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/github/webhook') {
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  // Pass the raw bytes: the signature covers them exactly.
  const result = await github.webhook({ headers: req.headers, body: Buffer.concat(chunks) });
  res.writeHead(result.status, { 'content-type': 'text/plain' }).end(result.body);
}).listen(3000);
```

In the App's (or repository's) webhook settings: payload URL `https://<your host>/github/webhook`, content type `application/json`, the same secret as `webhookSecret`, events **Issues** and **Issue comment**. Responses: `202` accepted or ignored, `200` for GitHub's ping, `401` for a bad signature, `404` when no secret is configured, `503` while the Source is stopped.

## 5. Review before you switch to `auto`

Start the bug-fix playbook in `observe` mode. It records `would_accept` decisions instead of starting work. After a week, list them and check each one:

```ts
// scripts/review.ts: run while the engine runs, or after
import { sqliteStore } from '@fyllo-agent/store-sqlite';

const store = sqliteStore({ path: 'data/fyllo.db' });
const since = new Date(Date.now() - 7 * 24 * 3600_000);
const decisions = await store.transaction((tx) =>
  tx.decisions.list({ playbook: 'bugfix', since, limit: 1000 }),
);
for (const d of decisions) {
  const trigger = await store.transaction((tx) => tx.triggers.get(d.triggers[0]!));
  console.log(d.at.toISOString(), d.kind, trigger?.data?.url, trigger?.data?.title, '-', d.reason);
}
// Also look at what it ignored: tx.decisions.list({ kinds: ['ignore'], since })
await store.close();
```

Inside the running application, `fyllo.decisions(query)` and `fyllo.trigger(id)` return the same.

## The GitHub tools

`github.tools({ workspace })` returns four host tools that act on the ticket's git workspace and its pull request, with the Source's client and identity:

| Tool | Risk | Arguments | Does |
|---|---|---|---|
| `github_push_branch` | `draft` | none | Pushes the ticket's branch (`fyllo/<shortName>`), fast-forward only. Returns the commit and a compare link. A refused push (nothing committed, the branch changed on GitHub) is a tool error with the reason. |
| `github_open_pr` | `draft` | `title`, `body`, `base?`, `draft?` | Opens a pull request from the ticket's branch into `base` (default: the branch the checkout started from). If one from that branch is already open, returns it, so a repeated call opens nothing twice. GitHub's validation errors (`No commits between …`) come back as tool errors. |
| `github_update_pr` | `draft` | `number`, `title?`, `body?`, `state?` | Changes the ticket's own pull request (its head is the ticket's branch); any other is refused. `state: 'closed'` closes it, `'open'` reopens it. |
| `github_search_issues` | `read` | `query`, `state?` (`open`, `closed`, `all`), `limit?` (default 10, at most 30) | GitHub's issue search, limited to the watched repositories. A query with `repo:`, `org:`, `user:` or `owner:` is invalid. Without `is:` or `type:` it finds issues only; add `is:pr` for pull requests. Each result has number, repo, title, state, labels, url and the first 300 characters of the body. |

The repository is the one the ticket's checkout was cloned from, and it must be one the Source watches: an HTTPS URL on the Source's GitHub host, such as `https://github.com/acme/shop.git`. For any other checkout the tools refuse. Titles and bodies pass through the framework's redaction before they reach GitHub.

```ts
// main.ts
import { allowlistGate, createFramework, definePlaybook } from '@fyllo-agent/core';
import { githubSource } from '@fyllo-agent/source-github';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const github = githubSource({ repos: ['acme/shop'], auth: { token: process.env.FYLLO_GITHUB_TOKEN ?? '' } });
const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/shop.git',
  isolation: { container: { image: 'my-app-dev:latest' } },
  credentials: (url) => github.gitCredentials(url),
});

const fixer = definePlaybook({
  // … id, match, stages as in the example below …
  workspace: 'git',
  tools: ['github_push_branch', 'github_open_pr', 'github_update_pr', 'github_search_issues'],
});

const fyllo = createFramework({
  store,
  runtime,
  sources: [github],
  gate: allowlistGate({ github: { humans: ['alice'] } }),
  playbooks: [fixer],
  workspaces: [git],
  tools: github.tools({ workspace: git }),
});
```

`workspace` needs `checkout(ticket)` and `push(ticket, { signal })`, which `gitWorkspace` has; `@fyllo-agent/source-github` doesn't depend on `@fyllo-agent/workspace-git`. In tests, where the repository is a local path, pass `repoOf: (url) => (url === localRepo ? 'acme/shop' : undefined)` to name the watched repository it stands for.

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
    'Look for duplicates with github_search_issues. If one exists, report `duplicate` with `duplicate_of`.',
    'Reproduce the bug with the smallest failing test, or a script if a test is impractical.',
    'If the expected behaviour is unclear, report `blocked` at `needs_decision` with one question.',
    'Fix the root cause, keep the change focused, and run the failing test and the related suite.',
    'Commit, push with github_push_branch, and open a pull request with github_open_pr that says',
    '"Fixes #<issue>" and states the cause, the fix and the evidence. Report `ready` at `pr_open`.',
    'Never merge, and never touch unrelated code.',
  ].join('\n'),

  workspace: 'git', // brings the workspace_* tools
  tools: ['github_push_branch', 'github_open_pr', 'github_update_pr', 'github_search_issues'],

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
- A labelled issue is `start`: with `mode: 'observe'` and a listed human who didn't address the agent (`inferred`), it becomes a `would_accept` decision. A listed human who mentions the agent is `explicit` and always runs.
- A comment that mentions the agent is a `candidate`: the router decides. The router isn't available yet, so such comments wait (their disposition shows `routing`).
- `pr_open → done` is reported by the worker for now. A later version ends the ticket when the pull request is merged (`endOn`).
- `workspace: 'git'` and the four [GitHub tools](#the-github-tools) let the worker change the code and open the pull request. `createFramework` refuses the playbook unless a `gitWorkspace` is in `workspaces` and `github.tools({ workspace })` in `tools`, as in step 2.

## Testing without GitHub

`@fyllo-agent/source-github/testing` has `fakeGitHub()`, an in-memory GitHub REST API. Pass its `fetch` and `baseUrl` to `githubSource`, change issues through it, and call `source.sync()` to poll at once:

```ts
import { githubSource } from '@fyllo-agent/source-github';
import { fakeGitHub } from '@fyllo-agent/source-github/testing';

const gh = fakeGitHub();                                    // accepts the token 'test-token'
const github = githubSource({
  repos: ['acme/app'],
  auth: { token: 'test-token' },
  fetch: gh.fetch,
  baseUrl: gh.baseUrl,
  pollIntervalMs: 3_600_000,                                 // the test polls with sync()
  backfillSince: new Date(0),
});
// … createFramework({ sources: [github], … }) and fyllo.start()
gh.openIssue('acme/app', { title: 'Login fails', labels: ['bug'], author: 'alice' });
gh.comment('acme/app', 1, 'bob', '@fyllo-bot please look');
await github.sync();
await fyllo.settle();
expect(await fyllo.decisions({ kinds: ['would_accept'] })).toHaveLength(1);
```

The fake also serves pull requests and issue search for the tools: `gh.pull(repo, number)` shows one, `gh.openPull(…)` opens one as a person, and `fakeGitHub({ checkPull })` refuses a new pull request with GitHub's message (for example after checking a local repository for the branch). See the [reference](reference/source-github.md) for the fake's full API.
