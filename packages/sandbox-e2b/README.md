# @fyllo-agent/sandbox-e2b

`e2bSandbox` is a `SandboxBackend` on [E2B](https://e2b.dev) and on clouds compatible with the E2B SDK. Combine it with a Workspace through `withSandbox` from `@fyllo-agent/core`.

## Rules

- One cloud sandbox per Ticket. The Ticket's id in the sandbox's metadata finds it again after a restart.
- E2B SDK types never leave this package.

## Design

See [Sandbox](../../content/docs/design/02-spi.md#sandbox) and [Isolation](../../content/docs/design/05-safety.md#isolation).

## Source layout

- `src/e2b-sandbox.ts`: the backend and its file operations.
- `src/exec.ts`: running a command in the sandbox.

## Tests

The tests replace the SDK's `Sandbox` with a fake on the host. To run the Sandbox contract against a real cloud:

```bash
FYLLO_LIVE_E2B_API_KEY=… FYLLO_LIVE_E2B_TEMPLATE=base \
  pnpm vitest run packages/sandbox-e2b/test/live.test.ts
```

Set `FYLLO_LIVE_E2B_DOMAIN` for a cloud other than E2B.

## Docs

[API](../../content/docs/usage/reference/sandbox-e2b.md)
