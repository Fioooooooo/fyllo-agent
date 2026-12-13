# @fyllo-agent/workspace-git

A `WorkspaceProvider` (kind `git`).
Each ticket gets its own checkout of a repository, on its own branch, cloned from a mirror on the host.
Workers get tools to read, search and edit files and to run commands.

## Rules

- No third-party dependencies. It runs the `git` and `grep` programs on the host.
- Commands run on the host, as the engine's user. There is no container.
- Credentials stay on the host. Workers never see them.

## Design

- `docs/design/02-spi.md`: the `WorkspaceProvider` interface and pushing a branch.
- `docs/design/05-safety.md`: credentials.

## Source layout

```
src/
  git-workspace.ts  gitWorkspace(): prepare and release a ticket's checkout
  tools.ts          workspace_read_file, workspace_search, workspace_write_file, workspace_edit_file, workspace_exec
  push.ts           push a ticket's branch from the host
  git.ts            run git, with credentials passed through an askpass helper
  exec.ts           run a command on the host
  input.ts          tool input parsing
  index.ts          the public API
```

## Docs

API reference: [docs/usage/reference/workspace-git.md](../../docs/usage/reference/workspace-git.md).
