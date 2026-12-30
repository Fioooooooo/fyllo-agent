# Fyllo

Fyllo is a Node.js / TypeScript framework for running agent work from events. A Source turns an event into a Trigger. The Gate checks who may start work, a Playbook matches it, and a Worker takes a Ticket through stages with evidence. Replies on the same Thread reach the open Ticket. Fyllo records decisions and queues effects so work can recover after a restart.

For example, a GitHub label can start a bug fix. The Worker edits a checkout and opens a pull request. A person reviews and merges it. Fyllo does not yet process PR reviews, route ambiguous requests with a model, or run an approval workflow.

Fyllo is pronounced FEE-loh (/ˈfiːloʊ/).

## Using Fyllo

- [Run your first Ticket](content/docs/usage/getting-started.md) without a model, tokens or GitHub.
- [Build an application](content/docs/usage/README.md): supported features, guides and API reference.
- After installing `@fyllo-agent/core`, point your coding agent at `node_modules/@fyllo-agent/core/docs/README.md`.

## Design

[Technical design](content/docs/design/README.md) explains the domain model and its trade-offs. The engine separates pure decisions (`decide`) from I/O. Integrations implement core interfaces without introducing vendor dependencies into core.

## Layout

| Package | Responsibility |
|---|---|
| [`@fyllo-agent/core`](packages/core/README.md) | Domain model, engine and adapter interfaces |
| [`@fyllo-agent/testing`](packages/testing/README.md) | In-memory Store, fake runtime, CLI Source, scenarios and contracts |
| [`@fyllo-agent/store-sqlite`](packages/store-sqlite/README.md) | Durable Store on `node:sqlite` |
| [`@fyllo-agent/runtime-ai-sdk`](packages/runtime-ai-sdk/README.md) | ModelClient for AI SDK providers |
| [`@fyllo-agent/source-github`](packages/source-github/README.md) | Issue Triggers, comments, branch and PR tools |
| [`@fyllo-agent/sandbox-local`](packages/sandbox-local/README.md) | A Sandbox backend on the host, without isolation |
| [`@fyllo-agent/sandbox-e2b`](packages/sandbox-e2b/README.md) | A Sandbox backend on E2B and compatible clouds |
| [`@fyllo-agent/workspace-git`](packages/workspace-git/README.md) | On-demand Git checkouts, branch switching and push inside a Sandbox |
| [`@fyllo-agent/kit-skills`](packages/kit-skills/README.md) | Agent Skills for Workers |
| [`@fyllo-agent/kit-mcp`](packages/kit-mcp/README.md) | MCP tools for Workers |

## Development

Requires Node.js 22.19 or later (24 recommended, see `.nvmrc`) and pnpm.

```bash
pnpm install
pnpm check        # typecheck + lint + documentation checks + tests
pnpm check:docs   # local links, package docs, TypeScript examples and offline scenarios
pnpm test         # tests only (Vitest); no build needed
pnpm build        # emit packages/*/dist with TypeScript project references
pnpm format       # apply Biome formatting and safe lint fixes
pnpm set-version 0.0.2   # set one version in every package
```

Tests import workspace packages from source (`vitest.config.ts` aliases `@fyllo-agent/*` to `packages/*/src`), so they run without a build.

### Maintaining docs

`pnpm install` runs `simple-git-hooks` through `prepare`. Before each commit, [the snapshot script](scripts/check/staged.sh) runs the root `check:*` scripts against **staged files** with installed dependencies. Fix and stage any failing changes before retrying. Unstaged edits and untracked files do not count.

To add a fast, offline check, define a `check:<name>` script in [package.json](package.json) alongside `check:docs`. Both pre-commit and `pnpm check` pick it up automatically. Checks can run concurrently, so keep them independent and read-only. Keep running `pnpm check` for lint and the full framework suite.

Run `pnpm run prepare` if install scripts were skipped or the hook command changes. The installer manages `pre-commit` and `commit-msg` and leaves other hooks alone. The `commit-msg` hook checks the [message format](content/guidelines/workflow.md#commit-messages). To keep a personal pre-commit hook, use `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1 pnpm install` and call `sh scripts/check/staged.sh` from that hook.

Upgrading from Fyllo's previous installer? If `git config --local --get core.hooksPath` prints `.githooks`, run `git config --local --unset core.hooksPath` before `pnpm install` to return to Git's default hooks directory.

Edit `content/docs/usage/`, not the copy in `packages/core/docs/` made at pack time. Keep its links self-contained. Use a first line like `// playbooks/bugfix.ts` in a complete TypeScript block to check it as a file. Named files share a project; `*.test.ts` examples run without credentials. Leave partial snippets unnamed.

### Adding a package

1. Create `packages/<name>/` with `package.json` (name `@fyllo-agent/<name>`, same version as the other packages), `tsconfig.json` (copy one from an existing package), `src/index.ts` and a short `README.md` (copy the shape of an existing one).
2. Add it to `references` in the root `tsconfig.json`, and to the package's own `references` for each workspace package it depends on.
3. Link its README above and add its API reference to [Using Fyllo](content/docs/usage/README.md).
4. Run `pnpm install` and `pnpm check`.
