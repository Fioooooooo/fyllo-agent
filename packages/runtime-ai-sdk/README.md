# @fyllo-agent/runtime-ai-sdk

A `ModelClient` on [AI SDK](https://ai-sdk.dev) 7.
It lets `loopRuntime` from `@fyllo-agent/core` use any AI SDK provider as its model.

## Rules

- AI SDK types never leave this package. Core and the SPI use Fyllo's own types.
- `ai` is a peer dependency. The application installs it and the provider packages it needs.

## Design

- `content/docs/design/02-spi.md`: the `ModelClient` interface (`packages/core/src/spi/model.ts`).

## Source layout

```
src/
  ai-sdk-client.ts  aiSdkClient(): Fyllo messages and tools to AI SDK and back; error classification
  index.ts          the public API
```

## Docs

API reference: [content/docs/usage/reference/runtime-ai-sdk.md](../../content/docs/usage/reference/runtime-ai-sdk.md).
