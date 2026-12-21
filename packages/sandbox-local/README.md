# @fyllo-agent/sandbox-local

`localSandbox` is a `SandboxBackend` on the host. Combine it with a Workspace through `withSandbox` from `@fyllo-agent/core`.

## Rules

- `localSandbox` runs commands as the engine user. A separate directory and a clean environment do not isolate commands from the host.

## Design

See [Sandbox](../../content/docs/design/02-spi.md#sandbox) and [Isolation](../../content/docs/design/05-safety.md#isolation).

## Source layout

- `src/local-sandbox.ts`: the backend.
- `src/exec.ts`: running a command on the host.

## Docs

[API](../../content/docs/usage/reference/sandbox-local.md)
