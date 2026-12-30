# Using Fyllo

[Run your first Ticket](getting-started.md) with a scripted Worker. No tokens, model or external services are required.

Fyllo coordinates work across events. Your application supplies Sources, a Gate, Playbooks, Tools, Workspaces, a runtime and a Store. Fyllo delivers follow-ups, enforces stage transitions and tool policies, and records changes and effects together. See [Concepts](concepts.md) for the lifecycle.

These pages ship in `@fyllo-agent/core`. Tell a coding agent: “Read `node_modules/@fyllo-agent/core/docs/README.md`, then follow the guide for this task.” Use the same version for all `@fyllo-agent/*` packages. The API can change before a stable release.

## Capabilities

| Area | Available now | Not available yet |
|---|---|---|
| Intake | Deduplication, `owner` and `context` subscriptions, Gate, Playbook matching and Router `accept` / `ignore` | Cross-Thread correlation, Router `attach` / `stop` |
| Work | Stages, evidence, Reports, tool policies, kits, per-Ticket Workspaces and [Worker limits](writing-a-playbook.md#worker-limits) | Approvals, hooks, child Tickets and spending budgets |
| Lifecycle | Worker slots, terminal stages, [`endOn` and human resume](writing-a-playbook.md#ending-and-resuming-a-ticket), effect retries, lease and recovery of open Tickets | Pause and the panel |
| GitHub | Issue events, replies, pushing a branch and opening a PR | PR, review and CI Triggers |

**Approvals:** a tool call requiring `approve` is denied; no approval request is sent.

## Guides

| Task | Read |
|---|---|
| Install and run a token-free example | [Getting started](getting-started.md) |
| Understand what your application provides and what Fyllo creates | [Concepts](concepts.md) |
| Start work, define stages, require evidence and compose kits | [Writing a Playbook](writing-a-playbook.md) |
| Grant tools, classify risk, use credentials or prepare a Workspace | [Giving Workers tools](giving-workers-tools.md) |
| Connect a system that has no adapter | [Writing a Source](writing-a-source.md) |
| Turn a GitHub issue into a pull request | [Connecting GitHub](connecting-github.md) |
| Configure a model provider or an internal gateway | [Choosing a model](choosing-a-model.md) |
| Test your application, including Git and GitHub, without tokens | [Testing](testing.md) |
| Deploy with SQLite, stop the engine and recover work | [Running in production](production.md) |
| Find out why an event did not start work | [Diagnosing a Trigger](reference/core.md#diagnosing-a-trigger) |

## API reference

| Page | Covers |
|---|---|
| [`@fyllo-agent/core`](reference/core.md) | `createFyllo`, domain types, Playbooks, tools, protocol, SPI and engine |
| [`@fyllo-agent/runtime-ai-sdk`](reference/runtime-ai-sdk.md) | `aiSdkClient`: a `ModelClient` for any AI SDK provider |
| [`@fyllo-agent/source-github`](reference/source-github.md) | `githubSource`: GitHub issues as Triggers, messages as comments, `tools()` for the ticket's branch and pull request; `fakeGitHub` for tests |
| [`@fyllo-agent/store-sqlite`](reference/store-sqlite.md) | `sqliteStore`: the Store on `node:sqlite` for one machine |
| [`@fyllo-agent/sandbox-local`](reference/sandbox-local.md) | `localSandbox`: a Sandbox backend on the host |
| [`@fyllo-agent/sandbox-e2b`](reference/sandbox-e2b.md) | `e2bSandbox`: a Sandbox backend on E2B and compatible clouds |
| [`@fyllo-agent/workspace-git`](reference/workspace-git.md) | `gitWorkspace`: on-demand clone, fetch, switch, push and Shell commands in a Sandbox |
| [`@fyllo-agent/testing`](reference/testing.md) | `createHarness`, `fakeRuntime`, `scriptedModel`, `cliSource`, `echoPlaybook`, `memoryStore`, the store and model client contract suites |
| [`@fyllo-agent/kit-skills`](reference/kit-skills.md) | `agentSkills` |
| [`@fyllo-agent/kit-mcp`](reference/kit-mcp.md) | `mcpServer` |
