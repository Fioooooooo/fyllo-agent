# `@fyllo-agent/source-github` reference

```bash
pnpm add @fyllo-agent/source-github
```

A Source for GitHub issues, and host tools for a worker's branch and pull request. No SDK: it uses `fetch` and `node:crypto`, and the GitHub REST API version `2026-03-10`. For setup and examples, read [Connecting GitHub](../connecting-github.md).

> **Status (M3, in progress):** the Source reads issues only; pull requests are skipped as Triggers. The tools open and update pull requests.

## `githubSource(options): GitHubSource`

```ts
interface GitHubSourceOptions {
  id?: string;                         // default 'github'
  repos: string[];                     // 'owner/repo'; throws on anything else
  auth: GitHubAuth;
  agent?: { login?: string; mentions?: string[] };
  pollIntervalMs?: number;             // default 60_000
  backfillSince?: Date;                // first start only
  webhookSecret?: string;              // without it, webhook() answers 404
  baseUrl?: string;                    // default 'https://api.github.com'
  fetch?: typeof fetch;                // default the global fetch
  clock?: () => Date;                  // default the system clock
  writeIntervalMs?: number;            // default 1000: minimum time between two comments
}

type GitHubAuth =
  | { token: string }
  | { app: { clientId?: string; appId?: string | number; privateKey: string; installationId: number } };

interface GitHubSource extends Source {
  webhook(request: WebhookRequest): Promise<WebhookResponse>;   // never throws
  sync(): Promise<void>;               // poll every repository now; rejects if the poll fails
  gitCredentials(url: string): Promise<{ username: string; password: string } | undefined>;
  tools(options: GitHubToolsOptions): ToolDefinition[];
}
interface GitHubToolsOptions {
  workspace: GitHubToolsWorkspace;     // gitWorkspace(…) fits
  repoOf?(url: string): string | undefined;   // default: the watched repository an HTTPS URL on this host names
}
interface GitHubToolsWorkspace {
  checkout(ticket: Pick<TicketInfo, 'shortName'>): Promise<{ url: string; base: string; branch: string } | undefined>;
  push(ticket: Pick<TicketInfo, 'id' | 'shortName'>, options: { signal: AbortSignal }):
    Promise<{ url: string; branch: string; commit: string; created: boolean; upToDate: boolean }>;
}
interface WebhookRequest { headers: Record<string, string | string[] | undefined>; body: string | Uint8Array }
interface WebhookResponse { status: number; body: string }
```

**Lifecycle.** `start(ctx)` resolves the agent's identity and creates each repository's cursor in `ctx.state` (`repo/<owner>/<repo>`: `{ baseline, cursor }`), then polls at once and every `pollIntervalMs` after each poll ends. A credentials error (`401`, `403`, `404` while resolving the identity) makes `start` reject; a temporary failure is logged, and the next poll tries again. `stop()` cancels the next poll and waits for running work. A failed poll is logged and leaves the cursor where it was; on a rate limit the next poll waits as long as GitHub asks.

**Identity.** With `agent.login`: `GET /users/<login>`. With a token: `GET /user`. With an App: `GET /app` (JWT) for the slug, then `GET /users/<slug>[bot]`. The agent is recognized by user id; everything it does is dropped.

**App auth.** The JWT is RS256 with `iss` = `clientId` (or `appId`), `iat` 60 s in the past and `exp` 9 minutes ahead. The installation token is fetched with `POST /app/installations/<id>/access_tokens` and renewed 5 minutes before it expires.

**Polling.** Per repository: `GET /repos/<repo>/issues?state=all&sort=updated&direction=asc&since=<cursor − 2 min>`, with the last ETag when the cursor hasn't moved (a `304` costs no rate limit). Per changed issue: its comments (`since`) and its events. Triggers are handed to `ctx.receive` in time order per issue; refetched ones are duplicates and change nothing. The cursor advances to the newest `updated_at` seen, after every issue was handed over.

**Triggers.** See [Connecting GitHub](../connecting-github.md#3-what-reaches-your-playbooks).

| Kind | Id |
|---|---|
| `issue.opened` | `<id>:<owner>/<repo>#<number>` |
| `issue.comment` | `<id>:comment/<comment id>` |
| `issue.labeled`, `issue.unlabeled`, `issue.closed`, `issue.reopened` | `<id>:event/<event id>` |

GitHub records a `labeled` event also for labels chosen when an issue is created, so an issue opened with a label produces `issue.opened` and then one `issue.labeled` per label.

**`send(message)`.** `message.to.target` must be `owner/repo#number`. Posts `text` plus `\n\n<!-- fyllo:message:<message.id> -->` as a comment, unless a comment by the agent with that marker exists (then returns its id). Results: `{ ok: true, messageId: '<comment id>' }`; `404`/`410` → `{ ok: false, retry: false, gone: true }`; `429`, a rate-limited `403`, `5xx` or a network error → `retry: true`; other errors (`401`, `422`, a `403` such as a locked issue) → `retry: false`.

**`read(ref, page, { signal })` and `threadOf(ref)`.** Refs: `owner/repo#<n>` (the issue), `owner/repo#<n>/comments`, `owner/repo#<n>/comment/<id>`; `threadOf` gives `<id>:owner/repo#<n>` for a watched repository (in the configured spelling, case aside) and `undefined` for anything else. The issue: `GET /repos/<repo>/issues/<n>`. The comments: that request for the count, then `GET /repos/<repo>/issues/<n>/comments?per_page=100&page=<p>` for the one or two pages holding the window. One comment: `GET /repos/<repo>/issues/comments/<id>`, `null` unless its `issue_url` is issue `<n>`. `404`/`410` → `null`; other failures throw a `GitHubError`. Pages follow the core's `read` defaults; see [Connecting GitHub](../connecting-github.md#3-what-reaches-your-playbooks) for what they contain.

**`gitCredentials(url)`.** Pass it as `gitWorkspace({ credentials: github.gitCredentials })`. For an HTTPS clone URL of a watched repository on this Source's GitHub host (`https://github.com/owner/repo`, with or without `.git`, case aside; for GitHub Enterprise Server the host of `baseUrl`), it returns `{ username: 'x-access-token', password }` with the token, or an installation token for a GitHub App (shared with the API requests and renewed 5 minutes before it expires). Any other URL gets `undefined`: another repository or host, `http:`, SSH, a URL with a user name or a query. Pushing needs `contents: write` on the repository.

**`tools({ workspace, repoOf? })`.** Four tools on the Source's client (its request queue, `writeIntervalMs` between writes, the agent's identity). Each call first resolves the ticket's target: `workspace.checkout(ctx.ticket)` (no checkout → tool error) and `repoOf(checkout.url)` (`undefined` → tool error, before any request). Arguments are checked, and unknown ones are invalid.

| Tool | Risk | Arguments | Requests and results |
|---|---|---|---|
| `github_push_branch` | `draft` | `{}` | `workspace.push(ctx.ticket, { signal })`. Text: `Pushed <branch> at <short commit> to <repo> (new branch).` or `<branch> is already at <short commit> on GitHub; nothing new to push.`, then `Compare: https://<host>/<repo>/compare/<base>...<branch>`. `data`: `{ repo, url, branch, commit, created, upToDate }`. An error named `GitPushError` → tool error `Not pushed: <message>`; anything else throws. |
| `github_open_pr` | `draft` | `title` (1–256), `body` (≤ 60 000), `base?`, `draft?` | `GET /repos/<repo>/pulls?head=<owner>:<branch>&state=open`; if one is open, returns it (`data.existing: true`). Otherwise `POST /repos/<repo>/pulls` with `ctx.redact(title)`, `ctx.redact(body)`, `head: <branch>`, `base` (default the checkout's `base`), `draft` (default `false`). `data`: `{ number, url, existing }`. A `422` → tool error `No pull request opened. GitHub 422: Validation Failed: <GitHub's messages>`. |
| `github_update_pr` | `draft` | `number`, at least one of `title`, `body`, `state` (`open`, `closed`) | `GET /repos/<repo>/pulls/<number>`; refused (tool error, no write) unless its head is `<branch>` in `<repo>`. Then `PATCH` with the changed fields, title and body through `ctx.redact`. `data`: `{ number, url, state }`. |
| `github_search_issues` | `read` | `query` (1–200), `state?` (`open`, `closed`, `all`), `limit?` (1–30, default 10) | `GET /search/issues?q=<query> [is:issue] [is:<state>] repo:<each watched repo>&per_page=<limit>`. `is:issue` is added unless the query has `is:` or `type:`. A query containing `repo:`, `org:`, `user:` or `owner:` (also negated or in parentheses) is invalid. Results from other repositories are dropped. Text: JSON `{ total, shown, items: [{ number, repo, title, state, pullRequest?, labels, url, preview }] }`; `preview` is the body's first 300 characters. |

Other GitHub failures throw a `GitHubError`, and the model sees `The tool failed: <message>`. Exported constants: `SEARCH_LIMIT_DEFAULT` (10), `SEARCH_LIMIT_MAX` (30).

**`webhook(request)`.** Checks `X-Hub-Signature-256` against the raw body (constant time). `ping` → `200`. `issues` and `issue_comment` deliveries for a watched repository and a non-PR issue → `202 accepted`, and the Source syncs that issue in the background. Other events and repositories → `202 ignored`. Bad or missing signature → `401`; no `webhookSecret` → `404`; payload without an issue → `400`; Source stopped → `503`.

### `verifySignature(secret, body, header): boolean`

The webhook signature check on its own, for applications that verify deliveries elsewhere.

### `GitHubError`

Thrown by `sync()` and logged by the poll loop: `{ status, retry, waitMs?, gone }`. `status` is `0` for network errors.

### `API_VERSION`

`'2026-03-10'`, sent as `X-GitHub-Api-Version`.

## `@fyllo-agent/source-github/testing`

### `fakeGitHub(options?): FakeGitHub`

An in-memory GitHub REST API that serves the endpoints the Source uses, with `link` pagination, ETags and `304`, token and App auth, and injected failures.

```ts
interface FakeGitHubOptions {
  tokens?: string[];            // accepted tokens; default ['test-token']
  tokenUser?: string;           // the login behind the tokens; default 'fyllo-bot'
  app?: { slug: string; iss: string; publicKey: string | KeyObject; installationId: number };   // JWTs are verified
  clock?: () => Date;           // timestamps and token expiry
  maxPerPage?: number;          // default 100; small values exercise pagination
  // refuses a new pull request with this message (a 422), as GitHub does when the head is
  // missing or has no commits beyond the base; default: every pull request is accepted
  checkPull?(repo: string, head: string, base: string): string | undefined;
}

interface FakeGitHub {
  fetch: typeof fetch;          // pass to githubSource({ fetch })
  baseUrl: string;              // pass to githubSource({ baseUrl })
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
  pull(repo: string, number: number): GhPull | undefined;   // as GET /repos/<repo>/pulls/<n> shows it
  openPull(repo: string, pull: { title: string; head: string; base: string; author?: string; body?: string }): number;   // as a person
  fail(failure: { method?: string; path?: RegExp | string; status: number; headers?: Record<string, string>; message?: string; times?: number }): void;
}
```

Besides the endpoints the poll uses, the fake serves `GET /repos/<repo>/issues/<n>` (with `comments`, the count, and `assignees`), `GET /repos/<repo>/issues/comments/<id>`, and for the tools:

- `GET /repos/<repo>/pulls` (`state`, `head=<owner>:<branch>`, `base` filters), `POST /repos/<repo>/pulls` (`422` for a missing title, an open pull request with the same head and base, or a `checkPull` refusal), `GET` and `PATCH /repos/<repo>/pulls/<n>` (`title`, `body`, `state`, `base`). A pull request is also an issue with `pull_request` set, sharing its number; it is opened by `tokenUser`, or `<slug>[bot]` with App auth. Its `html_url` ends in `/pull/<n>`.
- `GET /search/issues`: `repo:`, `is:issue`, `is:pr`, `is:open`, `is:closed` and `state:` qualifiers; every other word must appear in the title or body (case aside). Newest number first; `total_count` counts every match.

Users are created on first use (`author` defaults to `qa1`). Like GitHub, `openIssue` with `labels` also records a `labeled` event per label, by the author. Comments posted through the API are authored by `tokenUser`, or by `<slug>[bot]` with App auth.

## Checking against the real GitHub

A read-only test maps a repository's recent activity. It never writes:

```bash
FYLLO_GITHUB_TOKEN=… FYLLO_GITHUB_REPO=owner/repo FYLLO_GITHUB_DAYS=1 pnpm vitest run packages/source-github
```

A second check runs the example bug-fix playbook end to end against a real model and a repository created for the check. The worker's commands run in a container; it pushes its branch with the agent's identity and opens a pull request. It writes to the repository, so give it one made for it, with at least one commit:

```bash
FYLLO_LIVE_BASE_URL=… FYLLO_LIVE_API_KEY=… FYLLO_LIVE_MODEL=… \
FYLLO_GITHUB_LIVE_REPO=owner/fyllo-live-check \
FYLLO_GITHUB_APP_CLIENT_ID=… FYLLO_GITHUB_APP_KEY_FILE=path/to/app.pem FYLLO_GITHUB_APP_INSTALLATION_ID=… \
FYLLO_DOCKER_GIT_IMAGE=node:24 \
pnpm vitest run packages/source-github/src/live-bugfix.test.ts
```

- **Model:** any OpenAI-compatible endpoint. A turn is capped at 60 model steps.
- **Identity:** the GitHub App (installed on the repository, with **Contents** and **Pull requests: read and write**), or `FYLLO_GITHUB_BOT_TOKEN` for a bot account. Not a person's token: the agent acts as whoever the token belongs to.
- **Docker:** a local daemon and an image with `git` and `sh`.
- **What it does:** creates a branch `fyllo-live-<time>` from the default branch with a small app whose greeting is misspelled, starts a ticket from a CLI message, and lets the model reproduce, fix, commit, push and open a pull request into that branch. It passes when the ticket reaches `pr_open` (or `done`) with a pull request from `fyllo/<short name>` whose `greet.js` is fixed, or when the worker asks a question (`needs_decision`). It prints the ticket's reports, tool calls and messages, and the pull request's URL.
- **Afterwards:** the pull request and the branches stay for you to inspect; the default branch is never written. Delete the repository when you're done.
