# Workflow guidelines

Every agent working in this repository follows these rules.

## Scope

- Do only what the user asked. Add no extra features, options or hardening.
- List other ideas in one line each, and let the user choose.
- The user decides the direction. When a decision belongs to the user, stop and ask one clear question with 2–3 options, smallest first, and your recommendation.

## Design before code

- Show any design change by itself, and wait for the user's OK before coding.
- A new package, SPI, public option or configuration field is a design change. Only the user adds a package to the approved list in `scripts/check/packages.mjs`.
- Check the change against the [design docs](../docs/design/README.md) and the [code guidelines](code.md) before you start.

## Size alarm

- Before a change bigger than about 300 lines, stop and tell the user why it is needed.

## Local work by default

- Keep discussions, reviews and design drafts local. A request to edit a file authorizes that edit, not a branch, commit, push or pull request.
- "One task, one branch, one pull request" keeps tasks separate. It is not a requirement to publish every change.
- Report the result in the conversation. Unless the user asks for more, leave the changes unstaged.

## Branch names

- New features must use `feat/<name>`. Bug fixes must use `fix/<name>`. Any other prefix requires the user's explicit approval.
- Propose one complete branch name based on the task. Ask the user to confirm it, not to come up with a name. Wait for confirmation before creating or renaming the branch, even when the prefix is standard.
- Start the agreed task branch from the latest `main`. Never commit to `main` or reuse an unrelated task branch.

## Commits, pushes and pull requests

Each action requires the user's **explicit authorization for this task**. One instruction can authorize several actions. Never infer one from another. Design approval, passing checks and automated tool approvals do not count as user authorization. If a requested action needs an unauthorized step, ask only about that step.

| Action | Rule |
|---|---|
| Commit | Stage only the approved changes, inspect the staged diff and run `pnpm check`. Commit only after it passes. One commit per finished piece of work. |
| Push | Check the destination and every outgoing commit, including intermediate file versions. A local commit is not permission to publish it. |
| Open a pull request | A push is not permission to open a PR, even a draft. Target `main` and use the task report as the description. |

Keep Git history and GitHub records in English. Check branch names, file names and contents, commit messages, PR titles, descriptions and comments. If the staged changes or any outgoing commit contain a local draft or Chinese text, stop and tell the user. Translating a later revision does not remove an earlier one.

Never merge a pull request. The user reviews it and merges it.

## Commit messages

The `commit-msg` hook checks the first line: `<type>(<scope>): <subject>`, at most 72 characters, without a final period. Leave the second line empty, and explain the change in the body when the subject is not enough.

- **Type:** `feat`, `fix`, `refactor`, `docs`, `test` or `chore`.
- **Scope**, optional:
  - one package: its folder name under `packages/`, such as `core` or `kit-mcp`;
  - root files, such as scripts and configuration: `repo`;
  - several packages: no scope.
- **Docs:** docs that change with code use the code's type and scope. A docs-only change uses `docs`, with a package scope, `design`, `usage`, `guidelines` or no scope.

First lines: `feat(core): add the read protocol tool`, `chore(repo): check commit messages`, `docs(design): describe Sandbox recovery`.

One package:

```text
test(sandbox-e2b): run the tests on hosts without setsid

The fake sandbox runs the backend's shell scripts on the host, and macOS
has no setsid. A small Perl script now stands in for it there.
```

Several packages: leave out the scope, and list what changed in each package in the body.

```text
feat: add per-operation sandbox credentials

A Git operation can now use a credential that exists only while it runs.

- core: add optional credential bindings to the Sandbox SPI
- sandbox-e2b: support HTTPS egress rules and temporary SSH keys
- testing: let contract fixtures select the credential types they enable
```

## Reports

- After a task, give 3–5 bullets: what changed, where, and what is not done.
- Clearly mark guesses, failures and skipped steps.

