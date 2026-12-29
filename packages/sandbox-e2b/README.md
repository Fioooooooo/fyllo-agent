# @fyllo-agent/sandbox-e2b

`e2bSandbox` is a `SandboxBackend` on [E2B](https://e2b.dev) and on clouds compatible with the E2B SDK. Combine it with a Workspace through `withSandbox` from `@fyllo-agent/core`.

## Rules

- One cloud sandbox per Ticket. The Ticket's id in the sandbox's metadata finds it again after a restart.
- Reconnecting cleans up the enabled credential methods before returning the sandbox. HTTPS requires exclusive control of egress and resets it to the default.
- E2B SDK types never leave this package.

## Design

See [Sandbox](../../content/docs/design/02-spi.md#sandbox) and [Isolation](../../content/docs/design/05-safety.md#isolation).

## Source layout

- `src/e2b-sandbox.ts`: the backend and its file operations.
- `src/exec.ts`: running a command in the sandbox.
- `src/credential-queue.ts`: serialization and cancellation per sandbox id.
- `src/credential-steps.ts`: setup deadlines and cleanup in reverse order.
- `src/credentials.ts`: opt-in credential lifecycle and temporary SSH files.
- `src/egress.ts`: HTTPS Basic through E2B's egress proxy.

## Tests

The tests replace the SDK's `Sandbox` with a fake on the host. To run the Sandbox contract against a real cloud:

```bash
FYLLO_LIVE_E2B_API_KEY=… FYLLO_LIVE_E2B_TEMPLATE=base \
  pnpm vitest run packages/sandbox-e2b/test/live.test.ts
```

Set `FYLLO_LIVE_E2B_DOMAIN` for a cloud other than E2B. The contract creates a temporary Secret and stages a dummy SSH key. Each run uses a unique Ticket id.

To exercise the proxy, set `FYLLO_LIVE_E2B_BASIC_URL` to a trusted HTTPS test endpoint that returns 200 for Basic `alice:test-password` and 401 for anonymous requests. While the rule is active, the test also checks anonymous access to `example.com` (or `example.org` if the endpoint uses `example.com`). The template needs `curl` for this check.

## Docs

[API](../../content/docs/usage/reference/sandbox-e2b.md)
