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

## Branches and pull requests

- One task, one branch, one pull request.
- Start each task on a new branch from the latest `main`. Never commit to `main`.
- Commit on the task branch, with `pnpm check` passing. One commit per finished piece of work.
- When the task is done, push the branch and open a pull request against `main`. Its description is the task report (see below).
- Never merge a pull request. The user reviews it and merges it.

## Commit messages

The `commit-msg` hook checks the first line: `<type>(<scope>): <subject>`, at most 72 characters, without a final period. Leave the second line empty, and explain the change in the body when the subject is not enough.

- **Type:** `feat`, `fix`, `refactor`, `docs`, `test` or `chore`.
- **Scope**, optional:
  - one package: its folder name under `packages/`, such as `core` or `kit-mcp`;
  - root files, such as scripts and configuration: `repo`;
  - several packages: no scope.
- **Docs:** docs that change with code use the code's type and scope. A docs-only change uses `docs`, with a package scope, `design`, `usage`, `guidelines` or no scope.

Examples: `feat(core): add the read protocol tool`, `chore(repo): check commit messages`, `docs(design): describe Sandbox recovery`.

## Reports

- After a task, give 3–5 bullets: what changed, where, and what is not done.
- Clearly mark guesses, failures and skipped steps.
