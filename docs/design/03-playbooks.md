# 03 Playbooks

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

**Decision (v0.13):** an application declares each playbook in its own file with `definePlaybook`, as a Vite config uses `defineConfig`. `definePlaybook` returns the object unchanged, typed, and throws at once when the checks that need only this playbook fail ([validation](#validation-at-startup)), so the error points at the playbook's file. Fyllo ships no ready-made playbooks; its usage docs carry tested examples to copy and adapt ([02](02-spi.md#packages)).

```ts
// playbooks/bugfix.ts
export default definePlaybook({ id: 'bugfix', version: 1, /* … */ });
```

```ts
interface Playbook {
  id: string;                          // 'bugfix'
  version: number;                     // bump on any change; Mandates record it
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
  tools?: string[];                    // host-side tool names (application and package tools)
  builtinTools?: string[];             // runtime tools allowed (e.g. ['read','edit','shell']); needs `workspace`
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
  maxTurns?: number;
  maxCostUsd?: number;
  maxDurationMs?: number;              // wall clock from accept to end
  stallMs?: number;                    // no runtime event while working → Attention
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

Built-in runtime tools (shell, file edit) are guarded too, and so are a workspace's tools: `workspace_exec` refuses the workspace's `blockedCommands` ([02](02-spi.md#workspace), [05](05-safety.md)).

**Decision (v0.17):** without `actions`, a playbook gets `read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny'`: it may create what a person reviews, and nothing that changes live state. `approve` needs the Approval lifecycle (M7 in [08](08-roadmap.md)); until then a playbook that uses it is refused at startup.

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
| Worker | Framework base prompt → team sections → playbook `instructions` and stages → current stage with its description and allowed next stages and required evidence → workspace `describe` → environment. Tools: protocol tools + the playbook's `tools` + its workspace's `tools` + allowed `builtinTools`. |

Stage information is re-rendered on every model request, so it is always current (see [04](04-engine.md), prompt assembly).

## Validation at startup

`createFramework` refuses to start when:
- a stage's `next` names an unknown stage, or no terminal stage is reachable;
- a non-terminal stage has an empty `next` (a waiting stage) but the playbook has no `endOn`;
- a playbook names an unknown tool or workspace, or a built-in tool the runtime doesn't support; lists a workspace's tool in its own `tools`; or lists built-in tools without a `workspace` ([02](02-spi.md#workspace));
- a tool's input can't be converted to JSON Schema, a tool name breaks the naming rule, or two tools share a name ([02](02-spi.md#tools));
- `spawns` names an unknown playbook;
- an `irreversible` tool is reachable while `actions.irreversible` is `auto`. That combination doesn't exist: the type only allows `approve` or `deny`.

## Versioning

A playbook change bumps `version`. Open tickets keep running under their Mandate's version for instructions and stages. Guardrails (`actions`, `limits`, approvers) always use the **current** version, so tightening a rule takes effect immediately. When a ticket's version is behind, it receives a `policy_changed` Input that describes the difference.
