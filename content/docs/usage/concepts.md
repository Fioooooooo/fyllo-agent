# Concepts

Fyllo's concepts come in two levels:

1. **What you build.** Your application provides these parts and hands them to `createFramework`. Each part is an interface you implement or a definition you write, and Fyllo's packages provide ready-made ones.
2. **What Fyllo creates.** The engine creates and keeps these records while it runs. You read them in tests, logs and queries, but you never implement them.

> **Status:** approvals are not available yet. A tool call that the action policy sends to `approve` is refused.

## What you build

| Part | What it is | Ready-made | Guide |
|---|---|---|---|
| **Source** | Where events come from and where replies go. It turns events into Triggers and posts messages back. Implements `Source`. | `githubSource` (`@fyllo-agent/source-github`); `cliSource` in tests (`@fyllo-agent/testing`) | [Connecting GitHub](connecting-github.md) |
| **Gate** | Decides who may start work. Pure code, no model: for each Trigger it answers `explicit`, `inferred` or `none`. Implements `Gate`. | `allowlistGate` (`@fyllo-agent/core`) | [Gate](reference/core/playbooks.md#gate) |
| **Playbook** | One kind of work: what starts it, the instructions, its tools, stages and evidence. Written with `definePlaybook`. | none: you write your own | [Writing a playbook](writing-a-playbook.md) |
| **Tool** | An action a worker can take, with an input schema and a risk level. It runs in your process, so credentials stay out of the model. Written as a `ToolDefinition`. | `github.tools()` (`@fyllo-agent/source-github`) | [Giving workers tools](giving-workers-tools.md) |
| **WorkerKit** | Instructions and tools composed into a Playbook through `kits`. The application sets up and closes any resources. | [Markdown](reference/kit-markdown.md), [Agent Skills](reference/kit-skills.md), [MCP](reference/kit-mcp.md) | [Kits](writing-a-playbook.md#kits) |
| **Workspace** | Where a Ticket's worker works, for example a git checkout. Optional, one per Ticket. A Workspace can bring tools, but must not hold credentials. Implements `WorkspaceProvider`. | `withSandbox(backend, gitWorkspace(…), { kind: 'git' })` ([Git](reference/workspace-git.md)) | [Giving workers tools](giving-workers-tools.md) |
| **AgentRuntime** | Runs the agent sessions on a model. Implements `AgentRuntime`; usually `loopRuntime` on a `ModelClient`. | `loopRuntime` (`@fyllo-agent/core`) with `aiSdkClient` (`@fyllo-agent/runtime-ai-sdk`) | [Choosing a model](choosing-a-model.md) |
| **Store** | Where Fyllo keeps its state. Implements `Store`. | `sqliteStore` (`@fyllo-agent/store-sqlite`); `memoryStore` in tests (`@fyllo-agent/testing`) | [`@fyllo-agent/store-sqlite` reference](reference/store-sqlite.md) |

Pass these parts to [`createFramework`](reference/core.md#createframeworkoptions). See [Connecting GitHub](connecting-github.md#2-install-and-configure) for the complete wiring. Registering a Tool does not grant it to a Worker: the Playbook must select it, include a kit that grants it, or name a Workspace that supplies it.

## What Fyllo creates

In the order an event meets them.

**An event arrives**

| Concept | What it means for your application |
|---|---|
| **Trigger** | One event from a Source: kind, actor, text, data. Its id is unique within its Source, so a repeated event changes nothing. |
| **Actor** | Who caused a Trigger: `human`, `bot` or `system` (for example monitoring). Ids are per Source; Fyllo never maps them across Sources. |
| **Thread** | Triggers that belong together, as the Source defines them (one GitHub issue, one chat topic). |
| **Channel** | Where replies on a Thread go (a comment on the issue). Messages for one Ticket on one Channel go out in order. |

**Fyllo decides what to do**

| Concept | What it means for your application |
|---|---|
| **Match** | Your playbook's answer for a Trigger the Gate admitted: `start` (create a Ticket), `candidate` (ask the router) or `no`. |
| **Router** | A separate session that accepts or ignores one candidate Trigger at a time. Its only tool is `route`; only Workers do the work. |
| **Decision** | The recorded outcome for a Trigger: `accept`, `ignore`, or `would_accept` in `observe` mode. List them with `fyllo.decisions()`. |
| **Mandate** | What an accept grants a Ticket: the playbook and its version, the authority, who asked, and the scope. It never changes. |

**The work runs**

| Concept | What it means for your application |
|---|---|
| **Ticket** | One unit of authorized work, following one playbook. Everything about the work hangs on it. |
| **Stage** | The playbook milestone the Ticket is in. It changes only through a Report that the playbook allows. |
| **Assignment** | One worker session on a Ticket. A Ticket can have several over time. After a retry or restart the new Assignment includes a recovery note in its first card. |
| **Input** | Something delivered to the worker: for example, a new message on the Thread. An unconsumed Input can be delivered again to a new Assignment after recovery. |
| **Report** | The worker's statement through the `report` tool: `progress`, `ready`, `blocked`, `failed` or `dropped`, with the stage and evidence. The only way a worker changes the stage. |
| **Evidence** | A named result the playbook requires for a stage, such as a test log. Stored on the Ticket. |
| **Subscription** | A link between a Ticket and a Thread. An `owner` can claim human messages and [resume](writing-a-playbook.md#ending-and-resuming-a-ticket). A Worker can [follow](reference/core/worker.md#protocol-tools) another Thread for `context` without claiming messages or gaining authority. |

**People and durability**

| Concept | What it means for your application |
|---|---|
| **Approval** | A person's decision on one exact tool call or stage change. Not available yet. |
| **Attention** | Anything that waits on a person: a question, a blocked or failed Ticket, an effect that keeps failing. |
| **Effect** | A side effect (send a message, launch a worker, prepare a workspace) stored with the decision that caused it, then run after commit. Transient failures retry; permanent failures are parked. This is how Fyllo recovers after a crash. |
