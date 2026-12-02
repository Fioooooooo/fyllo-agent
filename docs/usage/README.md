# Using Fyllo

Everything you need to build an application on Fyllo: what the framework does, how to set up a project, how to implement each part, and the API reference.

These docs are written for developers and for their coding agents. They ship inside `@fyllo-agent/core`, so after installing it you can point an agent at them:

```
Read node_modules/@fyllo-agent/core/docs/README.md and follow it when building with Fyllo.
```

**Status:** milestone M1 code complete; checks against a live model and a real PostgreSQL server are pending. Available: the engine with durable stores on SQLite and Postgres, one active engine per store (lease), crash recovery, retried effects, the worker protocol tools, prompt assembly, the model loop (`loopRuntime`) and a model client for AI SDK (`@fyllo-agent/runtime-ai-sdk`). Pages are added here as each milestone adds features.

## What you build, and what Fyllo does

Fyllo runs the coordination: it takes in events, decides which work they start or belong to, runs isolated agent workers, enforces your rules and approvals, and recovers after crashes. Your application provides the parts that are specific to it:

| You provide | What it is |
|---|---|
| Sources | Where events come from and where replies go (GitHub, alerts, chat, …) |
| Playbooks | The kinds of work that exist, what starts them, their stages and rules |
| Tools | What workers can do, each with a risk level |
| Workspaces | Where workers run (a repository checkout, read-only access to logs, …) |
| A runtime | Which model the agents use, usually through `@fyllo-agent/runtime-ai-sdk` |
| A store | Where Fyllo keeps its state |

## Guides

In reading order. Guides without a link are planned.

| Guide | Covers |
|---|---|
| Getting started | Install the packages, configure a model, run a minimal application |
| Concepts | Source, Trigger, Thread, Playbook, Ticket, Stage, Approval: what each means for your application |
| Connecting a system | Write a Source for a system Fyllo doesn't support yet |
| [Writing a playbook](writing-a-playbook.md) | Matching, stages, evidence, approvals, hooks, limits; `observe` before `auto` |
| Giving workers tools | Host-side tools, risk levels, and why credentials stay out of the model |
| [Choosing a model](choosing-a-model.md) | Configure `runtime-ai-sdk` for a provider or an internal gateway; caching; failures; testing without tokens |
| [Testing your application](testing.md) | Scenario tests with `@fyllo-agent/testing`, without tokens |
| Running in production | Store, deployment, pause and stop, monitoring |

## API reference

| Page | Covers |
|---|---|
| [`@fyllo-agent/core`](reference/core.md) | `createFramework`, the `Source`, `AgentRuntime`, `ModelClient`, `Store` and `Observer` interfaces, `loopRuntime`, domain types, `allowlistGate`, `validatePlaybooks`, the engine core |
| [`@fyllo-agent/runtime-ai-sdk`](reference/runtime-ai-sdk.md) | `aiSdkClient`: a `ModelClient` for any AI SDK provider |
| [`@fyllo-agent/store-postgres`](reference/store-postgres.md) | `postgresStore`: the Store on PostgreSQL for production and several machines |
| [`@fyllo-agent/store-sqlite`](reference/store-sqlite.md) | `sqliteStore`: the Store on `node:sqlite` for one machine |
| [`@fyllo-agent/testing`](reference/testing.md) | `createHarness`, `fakeRuntime`, `scriptedModel`, `cliSource`, `echoPlaybook`, `memoryStore`, the store and model client contract suites |

Planned: `WorkspaceProvider`, `ToolDefinition`.
