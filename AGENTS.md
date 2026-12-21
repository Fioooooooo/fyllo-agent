# Fyllo

Framework for super-agent systems. The design lives in `content/docs/design/` (read `README.md` there first); it is the source of truth for concepts and names. The usage docs for people building on Fyllo live in `content/docs/usage/`.

## Guidelines

Read the guideline for your task before you start, and follow it. These rules come before your own defaults.

- [Code](content/guidelines/code.md): real needs only, no defensive code, no copied code, package boundaries, the pure engine.
- [Testing](content/guidelines/testing.md): no tokens, what to test, neutral fixtures, where tests live.
- [Docs](content/guidelines/docs.md): design docs show the design only, usage docs ship with core, the doc check.
- [Workflow](content/guidelines/workflow.md): scope, design before code, the size alarm, commits, reports.

## Hard rules

- **Real needs only.** Never invent scenarios, sample apps or "future users" to justify code.
- **No unplanned defensive code.** No guard, fallback or `try`/`catch` without a named requirement.
- **`@fyllo-agent/core` has no runtime dependencies** and imports no vendor SDK.
- **Do only what the user asked.** Show design changes first, and wait for the user's OK.
- **One task, one branch, one pull request.** Never commit to `main`, and never merge: the user reviews and merges.
- **Docs change with the code**, in the same change.

## Commands

- `pnpm check`: lint, the `check:*` scripts (types, unused code, packages, docs), tests. Run before committing.
- `pnpm test`: Vitest, runs from source without a build.
- `pnpm format`: Biome formatting and safe fixes.
