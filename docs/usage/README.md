# Using Fyllo

Everything you need to build an application on Fyllo: what the framework does, how to set up a project, how to implement each part, and the API reference.

These docs are written for developers and for their coding agents. They ship inside `@fyllo-agent/core`, so after installing it you can point an agent at them:

```
Read node_modules/@fyllo-agent/core/docs/README.md and follow it when building with Fyllo.
```

**Status:** milestone M3 (tools and workspaces) in progress; v1 (`0.1.0`) is the goal, and the API may change until then. M1's checks against a live model and a real PostgreSQL server are still pending. Available: the engine with durable stores on SQLite and Postgres, one active engine per store (lease), crash recovery, retried effects, the worker protocol tools, prompt assembly, the model loop (`loopRuntime`), a model client for AI SDK (`@fyllo-agent/runtime-ai-sdk`), `definePlaybook`, decision listing (`fyllo.decisions`), a Source for GitHub issues (`@fyllo-agent/source-github`), and host tools with input schemas, risk levels, a playbook's `actions`, capped results, the tool call ledger, secrets (`ToolContext.secrets`) and redaction, workspaces (`WorkspaceProvider`, prepared and released per ticket) with a fake for tests, `@fyllo-agent/workspace-git` (a git checkout per ticket with file and command tools, commands in a container per ticket, services from docker compose, pushing the ticket's branch), and the GitHub tools (push the branch, open and update the pull request, search issues). Not yet: the router, the full ticket lifecycle (`endOn`, limits, resume), correlation and hooks, approvals. A panel comes after v1. Pages are added here as each milestone adds features.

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
| [Connecting GitHub](connecting-github.md) | `@fyllo-agent/source-github`: identity, configuration, what reaches playbooks, the GitHub tools (push, pull requests, issue search), webhooks, reviewing `observe` mode, an example bug-fix playbook |
| [Giving workers tools](giving-workers-tools.md) | Host-side tools: defining one, input schemas (Zod, ArkType, Valibot, `toolInput`), risk levels and `actions`, long results, the tool call ledger, secrets and redaction, workspaces (`@fyllo-agent/workspace-git` or your own), naming, testing |
| [Choosing a model](choosing-a-model.md) | Configure `runtime-ai-sdk` for a provider or an internal gateway; caching; failures; testing without tokens |
| [Testing your application](testing.md) | Scenario tests with `@fyllo-agent/testing`, without tokens |
| [Installing a build](installing-a-build.md) | Install a pinned build of Fyllo from tarballs, without a registry; update it |
| Running in production | Store, deployment, pause and stop, monitoring |

## API reference

| Page | Covers |
|---|---|
| [`@fyllo-agent/core`](reference/core.md) | `createFramework`, `definePlaybook`, `ToolDefinition` and `toolInput`, the `Source`, `AgentRuntime`, `ModelClient`, `Store` and `Observer` interfaces, `loopRuntime`, domain types, `allowlistGate`, `validatePlaybooks`, the engine core |
| [`@fyllo-agent/runtime-ai-sdk`](reference/runtime-ai-sdk.md) | `aiSdkClient`: a `ModelClient` for any AI SDK provider |
| [`@fyllo-agent/source-github`](reference/source-github.md) | `githubSource`: GitHub issues as Triggers, messages as comments, `tools()` for the ticket's branch and pull request; `fakeGitHub` for tests |
| [`@fyllo-agent/store-postgres`](reference/store-postgres.md) | `postgresStore`: the Store on PostgreSQL for production and several machines |
| [`@fyllo-agent/store-sqlite`](reference/store-sqlite.md) | `sqliteStore`: the Store on `node:sqlite` for one machine |
| [`@fyllo-agent/workspace-git`](reference/workspace-git.md) | `gitWorkspace`: a git checkout per ticket, cloned from a host-side mirror, with file, search and command tools, commands in a container per ticket, docker compose services; `blockedBy` |
| [`@fyllo-agent/testing`](reference/testing.md) | `createHarness`, `fakeRuntime`, `scriptedModel`, `cliSource`, `echoPlaybook`, `memoryStore`, the store and model client contract suites |

