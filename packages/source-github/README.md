# @fyllo-agent/source-github

A `Source` for GitHub issues and a tool to open pull requests. Supply `workspace.push` to also offer a tool that pushes the ticket's branch.

## Rules

- No SDK: it calls the GitHub REST API (version `2026-03-10`) with `fetch`.
- Issues come in by polling with a bot token. A webhook handler can call `sync()` to poll at once.
- Pull requests are not Triggers yet.

## Design

- `content/docs/design/02-spi.md`: the `Source` and `ToolDefinition` interfaces.
- `content/docs/design/06-scenario-bugfix.md`: what this Source and its tools do in the bug-fix walkthrough.

## Source layout

```
src/
  github-source.ts  githubSource(): polling, webhook nudges, replies as comments
  map.ts            REST objects to Triggers (pure)
  resources.ts      what a worker can read through the Source: issues and comments
  tools.ts          githubTools(): optional github_push_branch, github_open_pr
  client.ts         a small REST client on fetch
  types.ts          the parts of GitHub's REST objects the Source reads
  testing/          @fyllo-agent/source-github/testing: an in-memory GitHub for tests
  index.ts          the public API
```

## Docs

API reference: [content/docs/usage/reference/source-github.md](../../content/docs/usage/reference/source-github.md).
