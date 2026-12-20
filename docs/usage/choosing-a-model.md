# Choosing a model

Fyllo talks to models through a `ModelClient`. `@fyllo-agent/runtime-ai-sdk` provides one for every [AI SDK](https://ai-sdk.dev) provider, and `loopRuntime` from `@fyllo-agent/core` turns it into the runtime that runs the Router and Workers. This guide sets it up for an OpenAI-compatible endpoint, such as an internal company gateway, and shows how to test it.

## 1. Install

```bash
pnpm add @fyllo-agent/core @fyllo-agent/runtime-ai-sdk ai@^7 @ai-sdk/openai-compatible
```

## 2. Configure the client and the runtime

```ts
// src/runtime.ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { loopRuntime } from '@fyllo-agent/core';
import { aiSdkClient } from '@fyllo-agent/runtime-ai-sdk';

export function createRuntime() {
  const gateway = createOpenAICompatible({
    name: 'gateway',                          // also the key for providerOptions
    baseURL: required('MODEL_BASE_URL'),      // the URL before /chat/completions, e.g. https://llm.example.internal/v1
    apiKey: required('MODEL_API_KEY'),
  });
  return loopRuntime(aiSdkClient({ providers: { gateway } }), {
    model: { provider: 'gateway', id: required('MODEL_ID') },   // the default for both roles
    maxSteps: 50,                                                // model requests per turn
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
```

Pass the runtime to `createFramework({ runtime: createRuntime(), … })`.

## 3. Pick the model per role

Set `roles.router.model` and `roles.worker.model` independently in `createFramework`. Each role defaults to the `model` given to `loopRuntime`. Each is a `ModelRef`: `{ provider, id, effort? }`, where `provider` is a key of `aiSdkClient({ providers })`.

```ts
createFramework({
  runtime: createRuntime(),
  roles: {
    router: { model: { provider: 'gateway', id: 'small-model' } },
    worker: { model: { provider: 'gateway', id: 'big-model', effort: 'medium' } },
  },
  // …
});
```

`effort` is one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. It is sent as `reasoning_effort`; leave it out for models that don't reason.

To use several providers, add them under different keys:

```ts
import { createAnthropic } from '@ai-sdk/anthropic';

aiSdkClient({
  providers: { gateway, anthropic: createAnthropic({ apiKey: required('ANTHROPIC_API_KEY') }) },
});
```

## 4. Prompt caching

Fyllo sends the parts of the worker prompt that rarely change first (framework rules, your team section, the playbook) and the parts that change last (current stage, policy). OpenAI-compatible APIs cache matching prompt prefixes on their own. For a provider with explicit cache breakpoints, mark the stable part:

```ts
aiSdkClient({
  providers: { anthropic },
  stableSystemOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
});
```

Usage events from the runtime report `cacheReadTokens` when the API returns them.

## 5. When the model API fails

A Router failure records `unavailable` without starting a Ticket. For Workers:

| What happens | What Fyllo does |
|---|---|
| Rate limit, timeout, 5xx | AI SDK retries the request (`maxRetries`, default 2). If it still fails, the turn ends, and the framework starts a fresh session with a recovery note after 10 s, then after 20 s. A third failure fails the ticket and tells the person. |
| 400, 401, 403, 404, unknown model or provider | The ticket fails at once, and the person is told. Fix the configuration. |
| A turn needs more than `maxSteps` requests | The turn fails like a permanent error. |

## 6. Test without tokens

Tests use `scriptedModel` from `@fyllo-agent/testing` in place of `aiSdkClient`, so the rest of the runtime is the real one:

```ts
import { loopRuntime } from '@fyllo-agent/core';
import { scriptedModel } from '@fyllo-agent/testing';

const model = scriptedModel([
  { toolCalls: [{ name: 'report', args: { state: 'progress', summary: 'Started' } }] },
  { text: 'Working on it.' },
]);
const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
```

See the [testing reference](reference/testing.md#scriptedmodelsteps-scriptedmodel) for the step format, and [`@fyllo-agent/runtime-ai-sdk`](reference/runtime-ai-sdk.md) for every option.
