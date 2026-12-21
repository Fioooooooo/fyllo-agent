# @fyllo-agent/workspace-git

A `SandboxedWorkspace`. Wrap it with `withSandbox(backend, git, { kind: 'git' })` from `@fyllo-agent/core`, with a backend such as `@fyllo-agent/sandbox-local`. Workers can acquire repositories from an allowlist and work on their Ticket branch.

## Rules

- Host-side Git mirrors use credentials. Sandbox checkouts receive bundles, not credentials.
- File, search and command tools run in the Sandbox. `localSandbox` runs commands as the engine user without isolation.

## Design

- `content/docs/design/02-spi.md`: the `WorkspaceProvider` interface and pushing a branch.
- `content/docs/design/05-safety.md`: credentials.

## Source layout

```
src/
  git-workspace.ts  allowlist, checkout records, bundle transfer, recovery and release
  tools.ts          repository, file, search and command tools
  push.ts           push a ticket's branch from the host
  git.ts            run git, with credentials passed through an askpass helper
  input.ts          tool input parsing
  index.ts          the public API
```

## Docs

API reference: [content/docs/usage/reference/workspace-git.md](../../content/docs/usage/reference/workspace-git.md).
