# 06 Scenario: bug fix

A tester opens a GitHub issue labelled `bug`. The system checks whether it is a real, reproducible bug, fixes it, and opens a pull request. A person reviews and merges. This document builds on [01](01-domain-model.md)–[05](05-safety.md).

## Components

| Part | Implementation |
|---|---|
| Source | `@fyllo-agent/source-github`: a reconcile poll of the REST API, with webhooks as a nudge to poll one issue at once; see [The GitHub Source](#the-github-source). Issues in M2; pull requests, reviews and checks in M5 ([08](08-roadmap.md)) |
| Gate | Allowlist: QA and dev accounts are `explicit` when they mention the agent, `inferred` otherwise; `dependabot[bot]` is `inferred`; everyone else `none` |
| Workspace | `git` from `@fyllo-agent/workspace-git`: a checkout (a clone of a host-side mirror) on branch `fyllo/<short-name>` in a container per ticket, plus a docker compose project (one per ticket, on the container's network) to run the app and tests. No secrets. |
| Host tools | `github_push_branch` (built on `GitWorkspace.push`, v0.26), `github_open_pr`, `github_update_pr`, `github_search_issues`; see [The GitHub tools](#the-github-tools). People are answered with `report` and `ack`, not a comment tool (v0.27). |
| Workspace tools | `workspace_list_files`, `workspace_read_file`, `workspace_search`, `workspace_write_file`, `workspace_edit_file`, `workspace_exec` (in the ticket's container; `git push`, `ssh`, `kubectl`, cloud CLIs blocked) |

## Threads and triggers

| Event | Trigger kind | Threads | Actor |
|---|---|---|---|
| Issue opened | `issue.opened` | `github-main:org/repo#123` | issue author |
| Issue comment | `issue.comment` | same | commenter |
| Issue labelled / unlabelled / closed / reopened | `issue.labeled`, `issue.unlabeled`, `issue.closed`, `issue.reopened` | same | actor |
| PR opened by the agent | `pr.opened` | `github-main:org/repo#456`, plus a link to `#123` | agent (dropped by the Source; the binding comes from the worker's report) |
| PR review / review comment | `pr.review`, `pr.review_comment` | `#456` | reviewer |
| CI result on the PR head | `pr.checks` | `#456` | `system` |
| PR merged / closed | `pr.merged`, `pr.closed` | `#456` | actor |

GitHub records no event when an issue's body is edited, so the Source has no `issue.edited`.

## The GitHub Source

Checked against GitHub's REST API documentation on 2026-12-03 (API version `2026-03-10`). M2 covers issues; pull requests are skipped until M5 ([08](08-roadmap.md)).

**Decision (v0.13): polling is the source of truth; webhooks only nudge.** GitHub's `issues` webhook carries no id of the issue event it reports, so a Trigger id built from a webhook can't match one built from the REST API, and a label change would arrive twice. The Source therefore builds Triggers from REST objects only. A webhook delivery for an issue only schedules an immediate sync of that issue; the periodic poll catches everything a webhook missed. A deployment without a public address runs on polling alone.

| Trigger | Id | From | Text | `data` beyond the common fields |
|---|---|---|---|---|
| `issue.opened` | `<src>:<owner>/<repo>#<n>` | the issue itself (`created_at`); GitHub has no "opened" event | title, blank line, body | |
| `issue.comment` | `<src>:comment/<comment id>` | issue comments | body | `comment` (id), `url` of the comment |
| `issue.labeled`, `issue.unlabeled` | `<src>:event/<event id>` | issue events | `labeled bug` | `label` |
| `issue.closed`, `issue.reopened` | `<src>:event/<event id>` | issue events | `closed` | `stateReason` when GitHub gives one |

- **`title`** (v0.28): the issue's title, on every kind, so a ticket started by `issue.labeled` is named after the issue, not `labeled bug`.
- **Common `data`:** `repo` (`owner/repo`), `number`, `title`, `url`, `state`, `labels` (the issue's labels when the Source fetched it), `author` (login).
- **Thread** `<src>:<owner>/<repo>#<n>`; **replyTo** `{ source: <src>, target: '<owner>/<repo>#<n>' }`.
- **Actor:** `{ id: login, kind: 'bot' | 'human', name: login }`, `bot` when GitHub's `user.type` is `Bot`. Gate allowlists list logins.
- **The agent's own identity** is recognized by GitHub user id, not login (not every bot login ends in `[bot]`). It is resolved on start: `GET /user` for a token; for a GitHub App, `GET /app` gives the slug and `GET /users/<slug>[bot]` the bot user. Its Triggers are dropped (Source rule 2).
- **`addressed: 'mention'`** when the text mentions one of the agent's handles (default `@<login>` without `[bot]`; configurable, since people can't type a GitHub App's bot login as a mention).
- **Cursor:** per repository in `ctx.state`: `baseline` (the first start, or a configured backfill date; nothing created before it becomes a Trigger) and `cursor` (the newest `updated_at` seen). A poll lists issues with `state=all&sort=updated&direction=asc&since=<cursor − 2 min>`, then per changed issue its comments (`since`) and its events. The first page carries an ETag, so an idle poll costs no rate limit (a `304` is free when authorized). Overlap and refetches are harmless: Trigger ids dedup.
- **Order:** per issue, `issue.opened` first, then comments and events by `created_at`.
- **Sending:** one comment per message, with a hidden marker `<!-- fyllo:message:<id> -->`. Before posting, the Source looks for a comment by the agent with that marker, so a retry after a crash never posts twice (GitHub keeps HTML comments in the body). `404`/`410`: `gone`. `401`, `422`, and a `403` that isn't a rate limit: permanent. `429`, a rate-limited `403`, `5xx` and network errors: retry.
- **Rate limits:** requests run one at a time, with at least 1 s between writes (GitHub's advice for secondary limits). On a rate limit the Source waits for `retry-after`, else for `x-ratelimit-reset`, else at least a minute.
- **Auth:** a token (fine-grained PAT, or a bot account's token), or a GitHub App: an RS256 JWT (`iss` = client id or app id, `iat` 60 s in the past, `exp` within 10 min) exchanged for an installation token (1 hour, refreshed 5 min before `expires_at`). No SDK: `fetch` and `node:crypto`.
- **Git credentials (v0.26):** `gitCredentials(url)` for `gitWorkspace({ credentials })`: for an HTTPS URL of a watched repository on the Source's GitHub host (`github.com` for `api.github.com`, the same host for GitHub Enterprise Server's `/api/v3`), `{ username: 'x-access-token', password }` with the token, or a fresh installation token for a GitHub App; `undefined` for anything else. Pushing needs the token or App to have `contents: write`.
- **Webhooks:** `webhook({ headers, body })` checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body, compared in constant time) and nudges a sync for `issues` and `issue_comment` deliveries of configured repositories. Unsigned deliveries are refused when a secret is configured; with no secret configured, webhooks are refused.

**Decision (v0.25): resources.** The Source implements `read` and `threadOf` ([02](02-spi.md#source)) for an issue of a configured repository; every ref belongs to the Thread `<src>:<owner>/<repo>#<n>`:

| Ref | Page | From |
|---|---|---|
| `<owner>/<repo>#<n>` | text: a header (number, title, state, `stateReason`, labels, assignees, author, created, updated, comments, url, and the pointer to the comments), a blank line, the body | `GET /repos/<owner>/<repo>/issues/<n>` |
| `<owner>/<repo>#<n>/comments` | items: every comment in time order, the latest 20 without `offset`; each a preview with its `read` pointer | the issue's `comments` count, then `GET …/issues/<n>/comments?per_page=100&page=…` (one or two pages) |
| `<owner>/<repo>#<n>/comment/<id>` | text: a header (id, author, created, updated, url), a blank line, the body | `GET /repos/<owner>/<repo>/issues/comments/<id>`, `null` unless its `issue_url` is issue `<n>` |

They show the issue as it is now: GitHub records no event for an edited body or comment, and comments made before the Source's baseline never became Triggers. A `404` or `410` is `null`; other failures throw like the poll's.

**Labels set at creation (checked against github.com, 2026-12-03, v0.14):** GitHub records a `labeled` issue event for every label chosen when an issue is created, from the web form and from the API alike (about 2 s after `created_at`). So `issue.labeled` alone tells a playbook that an issue got a label, once per label, whether it was set at creation or later. `issue.opened`'s `data.labels` are the labels when the Source fetched the issue and may already include them; a playbook that starts on both would count every new labelled issue twice. The `bugfix` playbook therefore starts on `issue.labeled` only.

## The GitHub tools

**Decision (v0.27).** `githubSource(…).tools({ workspace, repoOf? })` returns them; they use the Source's client (its one-request-at-a-time queue, the pause between writes, the agent's identity). `workspace` is what the ticket's git workspace offers (`checkout(ticket)`, `push(ticket, { signal })`, as `GitWorkspace` has them, [02](02-spi.md#workspace)); the GitHub package doesn't depend on the workspace package. The repository is the workspace's, `repoOf(checkout.url)`, by default the watched repository its HTTPS URL names; a URL that names none makes the tools refuse. They act only on what the ticket's work created, its branch and the pull request whose head is that branch, so they need no list of the ticket's threads.

| Tool | Risk | Arguments | Does |
|---|---|---|---|
| `github_push_branch` | `draft` | none | `workspace.push`: the ticket's branch, fast-forward only. The result names the commit and a compare link; a `GitPushError` becomes a tool error with its reason. |
| `github_open_pr` | `draft` | `title`, `body`, `base?`, `draft?` | A pull request from the ticket's branch into `base` (default: the branch the work started from). If one is already open for that head, it is returned instead, so a call repeated after a crash opens nothing twice. Title and body go through `ctx.redact`. GitHub's validation errors (no commits between the branches, the branch not pushed) come back as tool errors with GitHub's messages. |
| `github_update_pr` | `draft` | `number`, `title?`, `body?`, `state?` (`open`, `closed`) | Only the ticket's own pull request (its head is the ticket's branch in the workspace's repository); any other is refused. Closing is `draft`: a closed pull request can be reopened. |
| `github_search_issues` | `read` | `query`, `state?`, `limit?` (default 10, at most 30) | GitHub's issue search within the watched repositories: the tool adds their `repo:` qualifiers, refuses a query with its own `repo:`, `org:`, `user:` or `owner:` (several `repo:` qualifiers are ORed, so one more would widen the search), and drops any result from another repository. Without an `is:` or `type:` qualifier it adds `is:issue`. Each result: number, repository, title, state, labels, url, the body's first 300 characters. |

The pull request opened by the agent becomes the ticket's thread only in M5, when the Source reads pull requests and the work's own threads become `owner` Subscriptions ([08](08-roadmap.md)). Until then the worker reports the number, and the walkthrough stops at `pr_open`.

## Playbook

```ts
export const bugfix: Playbook = {
  id: 'bugfix',
  version: 1,
  description: 'Reproduce a reported bug and open a pull request that fixes it',

  match(t, a) {
    if (t.kind === 'issue.labeled' && t.data?.label === 'bug') return 'start';   // also for labels set at creation
    if (t.kind === 'issue.comment' && t.addressed === 'mention' && a.strength === 'explicit') return 'candidate';
    return 'no';
  },
  mode: 'observe',                       // switch to 'auto' after reviewing would_accept decisions
  priority: 'normal',

  instructions: file('playbooks/bugfix.md'),
  workspace: 'git',                      // brings the workspace_* tools
  tools: ['github_push_branch', 'github_open_pr', 'github_update_pr', 'github_search_issues'],

  initialStage: 'triage',
  stages: {
    triage:     { description: 'Understand the report; check for duplicates',
                  next: ['reproduced', 'not_reproducible', 'duplicate', 'needs_decision'] },
    reproduced: { description: 'Bug reproduced with a failing test or script',
                  next: ['fixed', 'needs_decision'], evidence: ['repro_steps', 'repro_output'] },
    fixed:      { description: 'Fix implemented; the reproduction now passes; suite green',
                  next: ['pr_open'], evidence: ['test_output'] },
    pr_open:    { description: 'PR open and ready for review; address review and CI',
                  next: [] },                      // waits here; ended by endOn (merge/close)
    needs_decision:   { description: 'Behaviour is ambiguous or the fix needs a design decision',
                        next: ['reproduced', 'fixed', 'not_reproducible'] },
    not_reproducible: { description: 'Could not reproduce after a reasonable attempt',
                        next: [], terminal: 'dropped', evidence: ['attempts'] },
    duplicate:        { description: 'Same as an existing issue or ticket',
                        next: [], terminal: 'dropped', evidence: ['duplicate_of'] },
  },
  endOn(t, ticket) {
    if (t.kind === 'pr.merged' && ticket.ownsPr(t)) return 'done';
    if (t.kind === 'pr.closed' && ticket.ownsPr(t)) return 'closed';
    if (t.kind === 'issue.closed' && t.actor.kind === 'human') return 'closed';
    return null;
  },

  actions: {
    read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny',
    approvers: { 'github-main': ['lead1', 'lead2'] }, approvalTimeoutMs: 24 * 3600_000,
  },
  limits: { maxTurns: 120, maxCostUsd: 8, maxDurationMs: 4 * 3600_000, stallMs: 20 * 60_000 },

  hooks: {
    async onAccept(ctx) {                // the full issue, comments and attachments as evidence before turn 1
      await ctx.attachEvidence(await snapshotIssue(ctx));
    },
    async onEnd(outcome, ctx) {
      if (outcome === 'dropped') await ctx.send(dropMessage(ctx.ticket));   // e.g. "Couldn't reproduce: <attempts summary>"
    },
  },

  communication: { ack: 'none', progress: 'none', maxWords: 100 },   // proactive: silent until there is a result
};
```

`needs_decision` is not terminal. The worker reports `blocked` with one concrete question. A person's answer on the issue arrives as an Input, and the worker moves on to `reproduced`, `fixed` or `not_reproducible`.

## Instructions (`playbooks/bugfix.md`, outline)

1. Read the issue and attachments. Restate the expected vs actual behaviour to yourself.
2. Search open tickets and issues for duplicates (`read tickets`, `github_search_issues`). If one exists, report `duplicate` with `duplicate_of`.
3. Start the app with the workspace's compose commands. Reproduce with the smallest possible failing test, or a script if a test is impractical. Capture the output.
4. If the expected behaviour is unclear or the fix would change a product decision, report `blocked`, stage `needs_decision`, with one question.
5. Fix the root cause, not the symptom. Keep the change focused. Run the failing test and the relevant suite.
6. Push via `github_push_branch` and open a PR via `github_open_pr` that references the issue. The PR body states the cause, the fix, and the evidence. Report `ready`, stage `pr_open`, with the PR number.
7. Handle review comments and CI failures on the PR. Resolve them silently when fixed, and give one sentence of reason when declining (a `report` message, replying on the PR from M5).
8. Never merge. Never touch unrelated code.

## Walkthrough

| # | Event | Engine | Question answered |
|---|---|---|---|
| 1 | Tester `qa1` opens #123 with label `bug` | Triggers `issue.opened` (`bugfix.match` → `no`: Decision `ignore`) and `issue.labeled` `bug`. Gate: `inferred` (not addressed). `bugfix.match` → `start`. Mode `observe` → Decision `would_accept`, listed by `fyllo.decisions`. | Identity, Authority |
| 1′ | Same, with mode `auto` | Ticket created. Subscribes to `#123`. Effects: `onAccept` hook (issue snapshot), `prepare_workspace`, `launch`. No acknowledgement (`ack: 'none'`). | Durability |
| 2 | Slot free | Worktree + compose project prepared. Worker session opened with the assignment card. | Concurrency |
| 3 | Worker reproduces | `report({ state: 'progress', stage: 'reproduced', evidence: [repro_steps, repro_output] })`: validated, stage updated, no message. | Stages |
| 4 | `qa1` comments "also happens on Firefox" | Fan-out to the ticket (it owns the human message on its thread). Delivered by steer. | Ownership |
| 5 | Worker fixes, pushes, opens PR #456 | `github_push_branch`, `github_open_pr` (draft risk, auto). `report({ state: 'ready', stage: 'pr_open', evidence: [test_output], message: 'Fixed in #456: …' })`. The ticket subscribes to `#456` (from M5). The framework posts the message on #123. | Communication |
| 6 | CI fails on #456 | `pr.checks` (system actor) fanned out as context. It wakes the idle worker, which fixes and pushes. | Lifecycle |
| 7 | Reviewer comments on #456 | Fan-out. The worker addresses it. If the comment asks for something else ("also refactor module X"), the worker hands it back → candidate → router (likely `ignore`, or `accept` as a new ticket if a listed dev asked). | Ownership |
| 8 | Lead merges #456 | `endOn` → `done`. `onEnd` hook. Workspace released, session closed after a grace period. | Lifecycle |
| 9 | A week later `qa1` comments on #123 "still broken" | The ticket ended (not stopped); the human message resumes it under the same Mandate after revalidation. | Lifecycle, Authority |

## What this scenario tests in the framework

- Deterministic start without the router; `observe` mode.
- Subscriptions across two threads (issue + PR); handback.
- Stage validation and evidence.
- `endOn` driven by Source events.
- The workspace with a runnable app: the hardest practical part, and entirely application code.
