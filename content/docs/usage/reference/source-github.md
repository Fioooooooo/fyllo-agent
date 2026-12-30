# `@fyllo-agent/source-github` reference

```bash
pnpm add @fyllo-agent/source-github
```

A Source for GitHub issues, and host tools for a worker's branch and pull request. No SDK: it uses `fetch` and the GitHub REST API version `2026-03-10`. For setup and examples, read [Connecting GitHub](../connecting-github.md).

> **Status:** the Source reads issues only; pull requests are skipped as Triggers. The tools push a branch and open a pull request.

## `githubSource(options): GitHubSource`

```ts
interface GitHubSourceOptions {
  id?: string;                         // default 'github'
  repos: string[];                     // 'owner/repo'
  token: string;                       // a bot account's token
  agent?: { login?: string; mentions?: string[] };
  pollIntervalMs?: number;             // default 60_000
  fetch?: typeof fetch;                // default the global fetch
  clock?: () => Date;                  // default the system clock
}

interface GitHubSource extends Source {
  sync(): Promise<void>;               // poll every repository now; rejects if the poll fails
  gitCredentials(url: string): Promise<{ username: string; password: string } | undefined>;
  tools(options: GitHubToolsOptions): ToolDefinition[];
}
interface GitHubToolsOptions {
  workspace: GitHubToolsWorkspace;     // application-provided repository and branch policy
  repoOf?(url: string): string | undefined;   // default: the watched repository an HTTPS URL on github.com names
}
export interface GitHubToolsWorkspace {
  repositoryName(name: string | undefined): string;   // throws for an unknown or missing name
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
    repository: string,
  ): Promise<{ url: string; base: string; branch: string } | undefined>;
  push?(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { repository: string; sandbox: Sandbox; signal: AbortSignal },
  ): Promise<{ url: string; branch: string; commit: string; created: boolean; upToDate: boolean }>;
}
```

**Lifecycle.** `start(ctx)` resolves the agent's identity and creates each repository's cursor in `ctx.state` (`repo/<owner>/<repo>`: `{ baseline, cursor }`), then polls at once and every `pollIntervalMs` after each poll ends. A credentials error (`401`, `403`, `404` while resolving the identity) makes `start` reject; a temporary failure is logged, and the next poll tries again. `stop()` cancels the next poll and waits for running work. A failed poll is logged and leaves the cursor where it was; on a rate limit the next poll waits as long as GitHub asks.

**Identity.** With `agent.login`: `GET /users/<login>`. Otherwise: `GET /user`. The agent is recognized by user id; everything it does is dropped.

**Polling.** Per repository: `GET /repos/<repo>/issues?state=all&sort=updated&direction=asc&since=<cursor − 2 min>`. Per changed issue: its comments (`since`) and its events. Triggers are handed to `ctx.receive` in time order per issue; refetched ones are duplicates and change nothing. The cursor advances to the newest `updated_at` seen, after every issue was handed over.

**Triggers.** See [Connecting GitHub](../connecting-github.md#3-what-reaches-your-playbooks).

| Kind | Id |
|---|---|
| `issue.opened` | `<id>:<owner>/<repo>#<number>` |
| `issue.comment` | `<id>:comment/<comment id>` |
| `issue.labeled`, `issue.unlabeled`, `issue.closed`, `issue.reopened` | `<id>:event/<event id>` |

GitHub records a `labeled` event also for labels chosen when an issue is created, so an issue opened with a label produces `issue.opened` and then one `issue.labeled` per label.

**`send(message)`.** `message.to.target` must be `owner/repo#number`. Posts `text` plus `\n\n<!-- fyllo:message:<message.id> -->` as a comment, unless a comment by the agent with that marker exists (then returns its id). Results: `{ ok: true, messageId: '<comment id>' }`; `404`/`410` → `{ ok: false, retry: false, gone: true }`; `429`, a rate-limited `403`, `5xx` or a network error → `retry: true`; other errors (`401`, `422`, a `403` such as a locked issue) → `retry: false`.

**`read(ref, page, { signal })` and `threadOf(ref)`.** Refs: `owner/repo#<n>` (the issue), `owner/repo#<n>/comments`, `owner/repo#<n>/comment/<id>`; `threadOf` gives `<id>:owner/repo#<n>` for a watched repository (in the configured spelling, case aside) and `undefined` for anything else. The issue: `GET /repos/<repo>/issues/<n>`. The comments: that request for the count, then `GET /repos/<repo>/issues/<n>/comments?per_page=100&page=<p>` for the one or two pages holding the window. One comment: `GET /repos/<repo>/issues/comments/<id>`, `null` unless its `issue_url` is issue `<n>`. `404`/`410` → `null`; other failures throw a `GitHubError`. Pages follow the core's `read` defaults; see [Connecting GitHub](../connecting-github.md#3-what-reaches-your-playbooks) for what they contain.

**`gitCredentials(url)`.** Call it in `gitWorkspace({ resolve })` and set `credentials: { type: 'https', ...auth }` if it returns a value. For an HTTPS clone URL of a watched repository on github.com (`https://github.com/owner/repo`, with or without `.git`, case aside), it returns `{ username: 'x-access-token', password }` with the token. Any other URL gets `undefined`: another repository or host, `http:`, SSH, a URL with a user name or a query. Pushing needs `contents: write` on the repository.

**`tools({ workspace, repoOf? })`.** Returns `[github_open_pr]` or, if `workspace.push` is supplied, `[github_push_branch, github_open_pr]`. The tools use the Source's client and identity. Each call first resolves the ticket's target: `workspace.checkout(ctx.ticket, repository)` (no checkout → tool error) and `repoOf(checkout.url)` (`undefined` → tool error, before any request). Arguments are checked, and unknown ones are invalid.

| Tool | Risk | Arguments | Requests and results |
|---|---|---|---|
| `github_push_branch` | `draft` | `repository?` | `workspace.push(ctx.ticket, { repository, sandbox, signal })`. Text: `Pushed <branch> at <short commit> to <repo> (new branch).` or `<branch> is already at <short commit> on GitHub; nothing new to push.`, then `Compare: https://github.com/<repo>/compare/<base>...<branch>`. `data`: `{ repo, url, branch, commit, created, upToDate }`. An error named `GitPushError` → tool error `Not pushed: <message>`; anything else throws. |
| `github_open_pr` | `draft` | `repository?`, `title` (1–256), `body` (≤ 60 000), `base?`, `draft?` | `GET /repos/<repo>/pulls?head=<owner>:<branch>&state=open`; if one is open, returns it (`data.existing: true`). Otherwise `POST /repos/<repo>/pulls` with `ctx.redact(title)`, `ctx.redact(body)`, `head: <branch>`, `base` (default the checkout's `base`), `draft` (default `false`). `data`: `{ number, url, existing }`. A `422` → tool error `No pull request opened. GitHub 422: Validation Failed: <GitHub's messages>`. |

Other GitHub failures throw a `GitHubError`, and the model sees `The tool failed: <message>`.

### `GitHubError`

Thrown by `sync()` and logged by the poll loop: `{ status, retry, waitMs?, gone }`. `status` is `0` for network errors.

### `API_VERSION`

`'2026-03-10'`, sent as `X-GitHub-Api-Version`.

## `@fyllo-agent/source-github/testing`

### `fakeGitHub(options?): FakeGitHub`

The testing entry exports `FakeRequest` and `FakeFailure`. Import the issue event shape `GhIssueEvent` from `@fyllo-agent/source-github`.

An in-memory GitHub REST API that serves the endpoints the Source uses, with `link` pagination, token auth, and injected failures.

```ts
interface FakeGitHubOptions {
  tokens?: string[];            // accepted tokens; default ['test-token']
  tokenUser?: string;           // the login behind the tokens; default 'fyllo-bot'
  clock?: () => Date;           // timestamps
  maxPerPage?: number;          // default 100; small values exercise pagination
  // refuses a new pull request with this message (a 422), as GitHub does when the head is
  // missing or has no commits beyond the base; default: every pull request is accepted
  checkPull?(repo: string, head: string, base: string): string | undefined;
}

interface FakeGitHub {
  fetch: typeof fetch;          // pass to githubSource({ fetch })
  baseUrl: string;              // 'https://api.github.com'
  requests: { method: string; path: string; query: Record<string, string>; body?: unknown }[];
  user(login: string, type?: 'User' | 'Bot'): GhUser;
  openIssue(repo: string, issue: { title: string; body?: string; author?: string; labels?: string[]; pullRequest?: boolean }): number;
  comment(repo: string, number: number, author: string, body: string): number;   // the comment id
  label(repo: string, number: number, label: string, actor?: string): void;
  unlabel(repo: string, number: number, label: string, actor?: string): void;
  close(repo: string, number: number, actor?: string): void;
  reopen(repo: string, number: number, actor?: string): void;
  editIssue(repo: string, number: number, change: { title?: string; body?: string }): void;   // no event, like GitHub
  assign(repo: string, number: number, login: string): void;
  editComment(repo: string, id: number, body: string): void;
  issue(repo: string, number: number): GhIssue | undefined;
  comments(repo: string, number: number): GhComment[];
  pull(repo: string, number: number): GhPull | undefined;   // in the shape GitHub's API returns it
  openPull(repo: string, pull: { title: string; head: string; base: string; author?: string; body?: string }): number;   // as a person
  fail(failure: { method?: string; path?: RegExp | string; status: number; headers?: Record<string, string>; message?: string; times?: number }): void;
}
```

Besides the endpoints the poll uses, the fake serves `GET /repos/<repo>/issues/<n>` (with `comments`, the count, and `assignees`), `GET /repos/<repo>/issues/comments/<id>`, and for the tools:

- `GET /repos/<repo>/pulls` (`state`, `head=<owner>:<branch>`, `base` filters), `POST /repos/<repo>/pulls` (`422` for a missing title, an open pull request with the same head and base, or a `checkPull` refusal). A pull request is also an issue with `pull_request` set, sharing its number; it is opened by `tokenUser`. Its `html_url` ends in `/pull/<n>`.

Users are created on first use (`author` defaults to `qa1`). Like GitHub, `openIssue` with `labels` also records a `labeled` event per label, by the author. Comments posted through the API are authored by `tokenUser`.

## Checking against the real GitHub

A check runs the example bug-fix playbook end to end against a real model and a repository created for the check. The worker runs commands in an E2B Sandbox with HTTPS egress enabled; it pushes its branch with the agent's identity and opens a pull request. It writes to the repository, so give it one made for it, with at least one commit:

```bash
FYLLO_LIVE_BASE_URL=… FYLLO_LIVE_API_KEY=… FYLLO_LIVE_MODEL=… \
FYLLO_LIVE_E2B_API_KEY=… FYLLO_LIVE_E2B_TEMPLATE=… \
FYLLO_GITHUB_LIVE_REPO=owner/fyllo-live-check \
FYLLO_GITHUB_BOT_TOKEN=… \
pnpm vitest run packages/source-github/test/live-bugfix.test.ts
```

- **Model:** any OpenAI-compatible endpoint. A turn is capped at 60 model steps.
- **Identity:** `FYLLO_GITHUB_BOT_TOKEN`, a bot account's token with **Contents** and **Pull requests: read and write** on the repository. Not a person's token: the agent acts as whoever the token belongs to.
- **What it does:** creates a branch `fyllo-live-<time>` from the default branch with a small app whose greeting is misspelled, starts a ticket from a CLI message, and lets the model reproduce, fix, commit, push and open a pull request into that branch. It passes when the ticket reaches `pr_open` (or `done`) with a pull request from `fyllo/<short name>` whose `greet.js` is fixed, or when the worker asks a question (`needs_decision`). It prints the ticket's reports, tool calls and messages, and the pull request's URL.
- **Afterwards:** the pull request and the branches stay for you to inspect; the default branch is never written. Delete the repository when you're done.

Both tools resolve `repository` against the application's `GitHubToolsWorkspace`. See [Connecting GitHub](../connecting-github.md#the-github-tools) for a PR-only example with `workspace_git`. Omit it only for one allowed repository. The checkout must be ready and mapped to a watched GitHub repository. Push also requires the Sandbox on the handle.
