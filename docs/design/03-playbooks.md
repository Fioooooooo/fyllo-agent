# 03 Playbooks

> Target Playbook model. For the fields you can use now, see [Writing a playbook](../usage/writing-a-playbook.md).

A playbook is how an application defines a kind of work. It builds on [01 Domain model](01-domain-model.md) and [02 SPI](02-spi.md).

## Why playbooks, not workflows

| Approach | Problem |
|---|---|
| A scripted workflow (a DAG of steps) | Real work loops and branches: a reproduction takes three attempts, an investigation follows the logs. A script either breaks or grows a branch per case. And if every step is fixed, the work doesn't need an agent. |
| Instructions only (prompt text) | Flexible, but nothing is enforced. "Ask before restarting a server" in a prompt is a request, not a guarantee. |
| **Playbook** | Deterministic **boundaries and milestones**, enforced in code. Free **judgment** inside them, guided by instructions. |

**Rule of thumb:** if it *must* happen, it is code (match, tools, stages, evidence, approvals, hooks, limits). If it needs judgment, it is prompt (instructions).

Keep stages coarse: 3–6 per playbook. If a playbook needs 15 stages, it has become a script again.

## Definition

An application declares each playbook in its own file with `definePlaybook`, as a Vite config uses `defineConfig`. `definePlaybook` returns the object unchanged; it only adds the type. Fyllo ships no ready-made playbooks; its usage docs carry tested examples to copy and adapt ([02](02-spi.md#packages)).

```ts
// playbooks/bugfix.ts
export default definePlaybook({ id: 'bugfix', version: 1, /* … */ });
```

```ts
interface Playbook {
  id: string;                          // 'bugfix'
  version: number;                     // bump for behavior or tool grant changes; Mandates record it
  description: string;                 // one line; the router sees this

  // ── What starts it ─────────────────────────────────────────────
  match(trigger: Trigger, admission: Admission): Match;
  correlate?: {                        // group triggers from different threads into one ticket
    key(trigger: Trigger): string | null;   // e.g. the service name of an alert
    windowMs: number;                  // join an open ticket with the same key started within this window
  };
  mode: 'off' | 'observe' | 'auto';    // for inferred starts; explicit requests always run
  priority: 'urgent' | 'normal' | 'low';

  // ── What the worker gets ───────────────────────────────────────
  instructions: string;                // natural language; becomes part of the worker's system prompt
  workspace?: string;                  // WorkspaceProvider kind; its tools come with it
  kits?: WorkerKit[];
  tools?: (string | ToolDefinition)[]; // registry names or definitions
  model?: { provider: string; id: string; effort?: string };   // override the worker default

  // ── Milestones ─────────────────────────────────────────────────
  stages: Record<string, StageSpec>;
  initialStage: string;
  endOn?(trigger: Trigger, ticket: TicketInfo): EndOutcome | null;   // e.g. PR merged → 'done'

  // ── Guardrails ─────────────────────────────────────────────────
  actions?: ActionPolicy;              // default: read and draft auto, reversible and irreversible deny
  limits: Limits;
  spawns?: string[];                   // playbook ids this one may start as child tickets

  // ── Fixed steps (no LLM) ───────────────────────────────────────
  hooks?: PlaybookHooks;

  // ── Talking to people ──────────────────────────────────────────
  communication: CommunicationPolicy;
}

type Match = 'start' | 'candidate' | 'no';

interface StageSpec {
  description: string;                 // shown to the worker and on the panel
  next: string[];                      // allowed transitions
  evidence?: string[];                 // evidence names required to ENTER this stage
  approval?: ApprovalSpec;             // a person must approve entering this stage
  terminal?: 'done' | 'dropped';       // entering it ends the ticket
}

type EndOutcome = 'done' | 'dropped' | 'closed';

interface ActionPolicy {
  read: 'auto';
  draft: 'auto' | 'approve';           // creates reviewable things: branches, PRs, draft docs, comments
  reversible: 'auto' | 'approve' | 'deny';
  irreversible: 'approve' | 'deny';
  autoAllow?: (call: { tool: string; args: unknown }) => boolean;   // narrow exceptions, e.g. restart of a stateless service
  approvers: ApproverSpec;             // who may approve, per Source identity
  approvalTimeoutMs: number;
}

interface Limits {
  maxTurns?: number;                   // Worker turns started across all Assignments of the Ticket
  maxCostUsd?: number;
  maxDurationMs?: number;              // wall clock from accept to end
  stallMs?: number;                    // no runtime event during a turn → interrupt the Worker
  maxApprovalsPending?: number;
}

interface PlaybookHooks {
  onAccept?(ctx: HookContext): Promise<void>;           // e.g. snapshot metrics as evidence
  onStage?(stage: string, ctx: HookContext): Promise<void>;
  onEnd?(outcome: EndOutcome | 'stopped' | 'failed', ctx: HookContext): Promise<void>;  // e.g. write the incident log
}

interface CommunicationPolicy {
  ack: 'worker' | 'template' | 'none';      // who acknowledges a new ticket (inferred work defaults to 'none')
  ackTemplate?: (t: TicketInfo) => string;
  progress: 'none' | 'stage';               // 'stage': one short message per stage change (use sparingly)
  maxWords: number;                         // hard cap for chat messages (default 100); see "Message length"
  channel?: 'origin' | ChannelAddress;      // default: the conversation that started the ticket
}
```

## Matching

The engine runs every enabled playbook's `match` on each admitted Trigger that no ticket owns:

| Results | Engine action |
|---|---|
| Exactly one `start` | Create the ticket directly (no router), subject to `mode` for inferred admissions |
| Several `start` | Treat them as `candidate` and let the router choose |
| Any `candidate`, no `start` | Send a candidate card to the router with the candidate playbooks |
| All `no`, admission `explicit` and the agent was addressed | Router candidate with the full playbook catalog. The router may accept under a playbook or reply that it can't help. |
| All `no`, otherwise | Decision `ignore` (reason: no playbook) |

`match` must be **pure and fast**: it inspects `trigger.kind`, `trigger.data` and the admission. It may not call an LLM or the network. Anything needing judgment returns `candidate`.

### Mode

| Mode | Inferred admission + `start` | Explicit admission |
|---|---|---|
| `off` | ignored | runs (the playbook is still usable on request) |
| `observe` | Decision `would_accept`: recorded (`fyllo.decisions`), no ticket | runs |
| `auto` | ticket created | runs |

Start every proactive playbook in `observe`. Switch to `auto` after reviewing the `would_accept` record.

### Correlation

If `correlate` is set and an open ticket of the same playbook has the same key and was started within `windowMs`, a new matching Trigger is **attached** to that ticket, which subscribes to the Trigger's thread, instead of starting a new one. This handles alert storms: 30 alerts for one service become one incident.

## End rules

`endOn(trigger, ticket)` is pure and synchronous. Evaluate it on a new Input from any subscribed Thread, including `context`, not the Trigger that created the Ticket. Return `null` for normal delivery or an `EndOutcome` (`done`, `dropped`, `closed`) to end the Ticket without a Worker turn or stage transition. Also evaluate the rule on a proposed resume: a matching end event cannot reopen the Ticket. Check Source-defined facts that tie the event to this Ticket: one Thread may have several subscribers, and the Gate for new work does not filter Inputs.

## Stages, evidence and reports

Workers change stage only through the `report` protocol tool:

```ts
report({
  state: 'progress' | 'ready' | 'blocked' | 'failed' | 'dropped',
  stage?: string,                     // requested transition
  evidence?: { name: string; kind: 'text' | 'log' | 'url' | 'file'; value: string }[],
  summary: string,                    // internal, for the router/panel (≤ 600 chars shown inline)
  message?: string,                   // for people; posted by the framework per CommunicationPolicy
  question?: string,                  // one concrete question for a person → Attention
});
```

The engine validates every report:

1. `stage` must be in `stages[current].next`. Otherwise the call is refused with the allowed transitions.
2. All `stages[stage].evidence` names must be present, in this report or attached earlier. Otherwise it is refused with the missing names.
3. If `stages[stage].approval` is set, an Approval is requested and the stage changes only once it is approved.
4. Entering a `terminal` stage ends the ticket with that outcome.
5. `message` is posted only when `state` is `ready`, `blocked` or `failed`, a `question` is present, or `communication.progress = 'stage'` and the stage changed. It is truncated to `maxWords`.
6. A message identical to one already sent to the same channel for this ticket is not posted again. The report is still accepted, and the reply tells the worker the message was already sent. This keeps a worker that repeats itself after a recovery from messaging people twice.

Because of rule 1, "stage" is reliable data. The panel shows "bugfix #123: reproduced" without anyone reading a transcript.

**Report states.** `ready` means the work waits for a person: review a PR, merge, act on a diagnosis. On an open ticket it always shows as `needs_person/review` until a person writes. Work that needs no person reports `progress`, or moves to a terminal stage, which ends the ticket.

**Message length.** `maxWords` counts words with `Intl.Segmenter`. Text without spaces (Chinese, Japanese) is counted per dictionary word, so 100 words of Chinese is roughly 150–250 characters. Counts can shift slightly between Node.js (ICU) versions. A separate `maxChars` cap may be added when a chat Source needs one.

## Actions and approvals

Every host-side tool has a risk level ([02](02-spi.md), [05](05-safety.md)). When a worker calls a tool, the framework validates the arguments, asks the tool for the risk of exactly these arguments, and applies the playbook's `ActionPolicy` (after the guard has checked that the tool is available, [02](02-spi.md#tools)). Protocol tools have no risk level and no policy:

| Policy | What happens |
|---|---|
| `auto` | Runs immediately |
| `approve` | **Does not run.** The engine stores an Approval with the exact tool and arguments, posts an approval request (`describeAction` text + approve/deny buttons) to the approvers' channel, and returns to the worker: `{ status: 'pending_approval', approvalId }`. On approve, the engine **executes the stored call itself** and delivers the result as an Input. On deny or expiry, it delivers the decision. |
| `deny` | Refused with a reason |

The framework executes the approved call itself, rather than letting the worker call again, so that **what runs is exactly what was approved**. The worker keeps working while approval is pending. It can investigate further, but it can't take the action.

A workspace's tools are guarded like any other tool ([02](02-spi.md#workspace)).

Without `actions`, a playbook gets `read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny'`: it may create what a person reviews, and nothing that changes live state. `approve` needs the Approval lifecycle, which is not built yet, so a call that needs approval is refused.

## Hooks

Hooks are plain application code for steps that don't need judgment. They run as **effects**, so they are durable and retried, and they must be idempotent.

| Hook | Typical use |
|---|---|
| `onAccept` | Gather fixed context before the worker starts: metrics snapshot, issue body and attachments, recent deploys. Attached as evidence, so the worker's first turn already has it. |
| `onStage` | Notify a channel when an incident is diagnosed; add a label to the issue |
| `onEnd` | Write the incident log; post the final summary; release the workspace |

```ts
interface HookContext {
  ticket: TicketInfo;
  evidence: Evidence[];
  attachEvidence(e: EvidenceInput): Promise<void>;
  send(text: string, to?: ChannelAddress): Promise<void>;   // through the outbox
  tools: { invoke(name: string, args: unknown): Promise<ToolResult> };   // risk policy still applies (no approval path: approve-level calls are refused)
  log: Logger;
}
```

## Spawning child tickets

The `spawn_ticket` protocol tool lets a worker start another playbook's work. For example, an incident whose root cause is a code bug starts a bug-fix ticket:

```ts
spawn_ticket({ playbook: 'bugfix', title: string, brief: string, threads?: ThreadRef[] })
```

- Allowed only if the target is in the parent's `spawns`.
- The child's Mandate is `derived` from the parent's: same actor, strength no higher than the parent's. The target playbook's `mode` applies as if it were an inferred start.
- Parent and child are linked. The parent subscribes to the child's primary thread for context, and the child's end is delivered to the parent as an Input.

## How a playbook reaches the agents

| Role | Sees |
|---|---|
| Router | The catalog: `id`, `description`, `priority` for candidate playbooks (all playbooks when nothing matched) |
| Worker | Framework base prompt → team sections → playbook `instructions`, kit instructions and stages → current stage with its description and allowed next stages and required evidence → workspace `describe` → environment. Tools: protocol tools + the playbook's `tools` + kit tools + its workspace's `tools`. |

Stage information is re-rendered on every model request, so it is always current (see [04](04-engine.md), prompt assembly).

## Kits

A `WorkerKit` is a plain value with optional Markdown `instructions` and optional `tools: ToolDefinition[]`. Core owns no kit lifecycle. Only Workers see kit instructions. Bump the Playbook version for changes to behavior or tool grants, not for knowledge content alone.

## No validation at startup

One exception: `createFramework` resolves tool names from the registry, takes inline definitions as given, then appends kit tools in order and Workspace tools. It rejects missing references, name conflicts and schema conversion errors (see [02](02-spi.md)). Launch uses the Ticket's recorded Workspace kind; if it changed, the list is recomposed and a conflict is a permanent launch error. Stage rules, name syntax and Workspace kinds are not checked at startup.

## Versioning

**Current behavior.** The Mandate records the version at acceptance. Launch and Report validation look up the configured Playbook by id. A restart can therefore give an existing Ticket new instructions and stage rules. There is no historical version lookup or `policy_changed` notification.

**Target behavior.** When behavior or tool grants change, bump `version` (see [Kits](#kits)). Open tickets keep running under their Mandate's version for instructions and stages. Guardrails (`actions`, `limits`, approvers) always use the **current** version, so tightening a rule takes effect immediately. When a ticket's version is behind, it receives a `policy_changed` Input that describes the difference.
