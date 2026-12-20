# `@fyllo-agent/runtime-ai-sdk` reference

A `ModelClient` on [AI SDK](https://ai-sdk.dev) 7: use any AI SDK provider as the model behind `loopRuntime`. See [Choosing a model](../choosing-a-model.md) for a walkthrough.

```bash
pnpm add @fyllo-agent/core @fyllo-agent/runtime-ai-sdk ai@^7
pnpm add @ai-sdk/openai-compatible          # or any other AI SDK provider package
```

`ai` is a peer dependency: your application installs it, together with the provider packages it uses.

## `aiSdkClient(options): ModelClient`

`AiSdkClientOptions` maps provider names to `ModelSource` values. `ProviderOptions` configures provider-specific request and cache settings.

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createFramework, loopRuntime } from '@fyllo-agent/core';
import { aiSdkClient } from '@fyllo-agent/runtime-ai-sdk';

const client = aiSdkClient({
  providers: {
    gateway: createOpenAICompatible({
      name: 'gateway',
      baseURL: process.env.MODEL_BASE_URL!,     // e.g. https://llm.example.internal/v1
      apiKey: process.env.MODEL_API_KEY,
    }),
  },
});
const runtime = loopRuntime(client, { model: { provider: 'gateway', id: 'some-model' } });
const fyllo = createFramework({ runtime, /* store, sources, gate, playbooks */ });
```

| Option | Default | Meaning |
|---|---|---|
| `providers` | required | Model sources by name. `ModelRef.provider` picks one and `ModelRef.id` is the model id. A source is an AI SDK provider (anything with `languageModel(id)`) or a function `(id) => LanguageModel`. |
| `maxRetries` | `2` | Retries inside one model request, with AI SDK's backoff. After that the error reaches the framework, which retries the turn in a fresh session (see the core reference, "Errors"). |
| `stableSystemOptions` | none | AI SDK provider options for the system message with the stable prompt sections. Use it for an explicit cache breakpoint, e.g. `{ anthropic: { cacheControl: { type: 'ephemeral' } } }`. OpenAI-compatible APIs cache prompt prefixes automatically and don't need it. |
| `providerOptions` | none | AI SDK provider options for every request, e.g. `{ gateway: { user: 'fyllo' } }` (the key is the provider's `name`). |

## What one request looks like

Each `complete()` is one `generateText` call with one step. Tools are passed without `execute`, so AI SDK returns the model's tool calls and `loopRuntime` runs them through the guard.

- **Prompt:** two system messages: the stable sections (base, team, playbook), then this request's context (current stage, policy). The stable one comes first, so prefix caching keeps working when the stage changes.
- **Messages:** Fyllo's `user`, `assistant` and `tool` messages become AI SDK messages. A failed tool result (`isError`) is sent as an error result.
- **Model:** `ModelRef.effort` becomes AI SDK's `reasoning` setting: one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Any other value is a `PermanentError`. For OpenAI-compatible APIs it is sent as `reasoning_effort`.
- **Response:** the text (omitted when empty), the tool calls with the provider's ids, and usage (`cacheReadTokens` when the API reports cached tokens). A tool call whose arguments aren't valid JSON, or that names an unknown tool, is passed on unchanged; the loop answers it with an error result, so the model can try again.
- **Finish:** `tool-calls` → `tool_calls`; `length` → `length`; `error` and `interrupted` → `error` (a transient failure); `stop`, `content-filter` and `other` → `stop`.

## Errors

| Error | Becomes |
|---|---|
| HTTP 400, 401, 403, 404, 405, 413, 422 (not marked retryable) | `PermanentError`: the ticket fails and the person is told |
| HTTP 408, 409, 429, 5xx, network errors, timeouts | `TransientError`: the framework retries the turn in a fresh session, twice |
| Unknown `ModelRef.provider`, a model id the provider rejects, an unknown `effort`, an invalid prompt, a missing API key | `PermanentError` |
| The request was aborted (`interrupt`) | Passed through unchanged |

After AI SDK's own retries are used up, the last API error is classified, not the retry wrapper.

## Testing

`aiSdkClient` passes `modelClientContract` from `@fyllo-agent/testing/contract` with `@ai-sdk/openai-compatible` against a local fake chat-completions server. To test your application without tokens, use `scriptedModel` from `@fyllo-agent/testing` instead of `aiSdkClient`; everything else stays the same.
