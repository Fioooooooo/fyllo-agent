# 06 Scenario: bug fix

A tester opens a GitHub issue labelled `bug`. The system checks whether it is a real, reproducible bug, fixes it, and opens a pull request. A person reviews and merges. This document builds on [01](01-domain-model.md)–[05](05-safety.md).

## Components

| Part | Implementation |
|---|---|
| Source | `@fyllo-agent/source-github`: GitHub App webhooks (`issues`, `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `check_suite`) + a reconcile poll every 5 min for followed threads |
| Gate | Allowlist: QA and dev accounts are `explicit` when they mention the agent, `inferred` otherwise; `dependabot[bot]` is `inferred`; everyone else `none` |
| Workspace | `git+compose`: a worktree on branch `agent/<short-name>`, plus a docker compose project per ticket (unique project name and ports) to run the app and tests. No secrets. |
| Host tools | `github.comment`, `github.push_branch`, `github.open_pr`, `github.update_pr`, `github.search_issues` |
| Built-in tools | `read`, `edit`, `grep`, `shell` (in the workspace container; `git push`, `ssh`, `kubectl`, cloud CLIs blocked) |

## Threads and triggers

| Event | Trigger kind | Threads | Actor |
|---|---|---|---|
| Issue opened | `issue.opened` | `github-main:org/repo#123` | issue author |
| Issue comment | `issue.comment` | same | commenter |
| Issue labelled / edited / closed | `issue.labeled`, `issue.edited`, `issue.closed` | same | actor |
| PR opened by the agent | `pr.opened` | `github-main:org/repo#456`, plus a link to `#123` | agent (dropped by the Source; the binding comes from the worker's report) |
| PR review / review comment | `pr.review`, `pr.review_comment` | `#456` | reviewer |
| CI result on the PR head | `pr.checks` | `#456` | `system` |
| PR merged / closed | `pr.merged`, `pr.closed` | `#456` | actor |

## Playbook

```ts
export const bugfix: Playbook = {
  id: 'bugfix',
  version: 1,
  description: 'Reproduce a reported bug and open a pull request that fixes it',

  match(t, a) {
    if (t.kind === 'issue.opened' && hasLabel(t, 'bug')) return 'start';
    if (t.kind === 'issue.labeled' && t.data?.label === 'bug') return 'start';
    if (t.kind === 'issue.comment' && t.addressed === 'mention' && a.strength === 'explicit') return 'candidate';
    return 'no';
  },
  mode: 'observe',                       // switch to 'auto' after reviewing would_accept decisions
  priority: 'normal',

  instructions: file('playbooks/bugfix.md'),
  workspace: 'git+compose',
  tools: ['github.comment', 'github.push_branch', 'github.open_pr', 'github.update_pr', 'github.search_issues'],
  builtinTools: ['read', 'edit', 'grep', 'shell'],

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
2. Search open tickets and issues for duplicates (`read tickets`, `github.search_issues`). If one exists, report `duplicate` with `duplicate_of`.
3. Start the app with the workspace's compose commands. Reproduce with the smallest possible failing test, or a script if a test is impractical. Capture the output.
4. If the expected behaviour is unclear or the fix would change a product decision, report `blocked`, stage `needs_decision`, with one question.
5. Fix the root cause, not the symptom. Keep the change focused. Run the failing test and the relevant suite.
6. Push via `github.push_branch` and open a PR via `github.open_pr` that references the issue. The PR body states the cause, the fix, and the evidence. Report `ready`, stage `pr_open`, with the PR number.
7. Handle review comments and CI failures on the PR. Resolve them silently when fixed, and give one sentence of reason when declining.
8. Never merge. Never touch unrelated code.

## Walkthrough

| # | Event | Engine | Question answered |
|---|---|---|---|
| 1 | Tester `qa1` opens #123 with label `bug` | Trigger `issue.opened`. Gate: `inferred` (not addressed). `bugfix.match` → `start`. Mode `observe` → Decision `would_accept`, shown on the panel. | Identity, Authority |
| 1′ | Same, with mode `auto` | Ticket created. Subscribes to `#123`. Effects: `onAccept` hook (issue snapshot), `prepare_workspace`, `launch`. No acknowledgement (`ack: 'none'`). | Durability |
| 2 | Slot free | Worktree + compose project prepared. Worker session opened with the assignment card. | Concurrency |
| 3 | Worker reproduces | `report({ state: 'progress', stage: 'reproduced', evidence: [repro_steps, repro_output] })`: validated, stage updated, no message. | Stages |
| 4 | `qa1` comments "also happens on Firefox" | Fan-out to the ticket (it owns the human message on its thread). Delivered by steer. | Ownership |
| 5 | Worker fixes, pushes, opens PR #456 | `github.open_pr` (draft risk, auto). `report({ state: 'ready', stage: 'pr_open', evidence: [test_output], message: 'Fixed in #456: …' })`. The ticket subscribes to `#456`. The framework posts the message on #123. | Communication |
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
