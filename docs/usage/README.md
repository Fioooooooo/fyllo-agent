# Using Fyllo

Everything you need to build an application on Fyllo: what the framework does, how to set up a project, how to implement each part, and the API reference.

These docs are written for developers and for their coding agents. They ship inside `@fyllo-agent/core`, so after installing it you can point an agent at them:

```
Read node_modules/@fyllo-agent/core/docs/README.md and follow it when building with Fyllo.
```

**Status:** the API may change before a stable release. The check against a live model has not run yet. Available: the engine with a durable store on SQLite, one active engine per store (lease), crash recovery, retried effects, the worker protocol tools, prompt assembly, the model loop (`loopRuntime`), a model client for AI SDK (`@fyllo-agent/runtime-ai-sdk`), `definePlaybook`, decision listing (`fyllo.decisions`), a Source for GitHub issues (`@fyllo-agent/source-github`), and host tools with input schemas, risk levels, a playbook's `actions`, capped results, the tool call ledger, secrets (`ToolContext.secrets`) and redaction, workspaces (`WorkspaceProvider`, prepared and released per ticket) with a fake for tests, `@fyllo-agent/workspace-git` (a git checkout per ticket with file and command tools, commands on the host, pushing the ticket's branch), and the GitHub tools (push the branch, open the pull request). Not yet: the router, the full ticket lifecycle (`endOn`, limits, resume), correlation and hooks, approvals. A panel comes later. Pages are added here as features are added.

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
| [Concepts](concepts.md) | The two levels: the parts you build (Source, Gate, Playbook, Tool, Workspace, Runtime, Store) and what Fyllo creates from them (Trigger, Thread, Ticket, Stage, Report, …) |
| Connecting a system | Write a Source for a system Fyllo doesn't support yet |
| [Writing a playbook](writing-a-playbook.md) | Matching, stages, evidence, approvals, hooks, limits; `observe` before `auto` |
| [Connecting GitHub](connecting-github.md) | `@fyllo-agent/source-github`: identity, configuration, what reaches playbooks, the GitHub tools (push, pull requests), reviewing `observe` mode, an example bug-fix playbook |
| [Giving workers tools](giving-workers-tools.md) | Host-side tools: defining one, input schemas (Zod, ArkType, Valibot, `toolInput`), risk levels and `actions`, long results, the tool call ledger, secrets and redaction, workspaces (`@fyllo-agent/workspace-git` or your own), naming, testing |
| [Choosing a model](choosing-a-model.md) | Configure `runtime-ai-sdk` for a provider or an internal gateway; caching; failures; testing without tokens |
| [Testing your application](testing.md) | Scenario tests with `@fyllo-agent/testing`, without tokens |
| Running in production | Store, deployment, pause and stop, monitoring |

## API reference

| Page | Covers |
|---|---|
| [`@fyllo-agent/core`](reference/core.md) | `createFramework`, `definePlaybook`, `ToolDefinition` and `toolInput`, the `Source`, `AgentRuntime`, `ModelClient`, `Store` and `Observer` interfaces, `loopRuntime`, domain types, `allowlistGate`, `validatePlaybooks`, the engine core |
| [`@fyllo-agent/runtime-ai-sdk`](reference/runtime-ai-sdk.md) | `aiSdkClient`: a `ModelClient` for any AI SDK provider |
| [`@fyllo-agent/source-github`](reference/source-github.md) | `githubSource`: GitHub issues as Triggers, messages as comments, `tools()` for the ticket's branch and pull request; `fakeGitHub` for tests |
| [`@fyllo-agent/store-sqlite`](reference/store-sqlite.md) | `sqliteStore`: the Store on `node:sqlite` for one machine |
| [`@fyllo-agent/sandbox`](reference/sandbox.md) | `withSandbox`, `localSandbox` and contracts |
| [`@fyllo-agent/workspace-git`](reference/workspace-git.md) | `gitWorkspace`: on-demand Git checkouts in a Sandbox, file tools, commands and push |
| [`@fyllo-agent/testing`](reference/testing.md) | `createHarness`, `fakeRuntime`, `scriptedModel`, `cliSource`, `echoPlaybook`, `memoryStore`, the store and model client contract suites |
| [`@fyllo-agent/kit-markdown`](reference/kit-markdown.md) | `markdownKnowledge` |
| [`@fyllo-agent/kit-skills`](reference/kit-skills.md) | `agentSkills` |
| [`@fyllo-agent/kit-mcp`](reference/kit-mcp.md) | `mcpServer` |
