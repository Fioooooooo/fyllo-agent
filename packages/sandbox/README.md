# @fyllo-agent/sandbox

`withSandbox` combines a `SandboxBackend` and a `SandboxedWorkspace` into a `WorkspaceProvider` for a Playbook.

## Rules

- The backend owns files and processes. The Workspace owns its host records.
- `localSandbox` runs as the engine user. A separate directory and a clean environment do not isolate commands from the host.

## Design

See [Sandbox](../../docs/design/02-spi.md#sandbox) and [Isolation](../../docs/design/05-safety.md#isolation).

## Source layout

- `src/index.ts`: public types and exports.
- `src/with-sandbox.ts`: preparation and release order.
- `src/local-sandbox.ts`, `src/exec.ts` and `src/paths.ts`: local backend.
- `src/contract/`: Vitest suites for backend and Workspace implementations.

## Docs

[API and contract suites](../../docs/usage/reference/sandbox.md)
