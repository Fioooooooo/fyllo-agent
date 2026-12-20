# Writing a playbook

A playbook defines one kind of work: what starts it, what the worker is told, and the milestones (stages) the work must pass. The engine checks stage transitions, evidence names and tool permissions in code. Use `instructions` to explain how the Worker should do the work.

> **Status:** this page covers the fields available today. Correlation, approvals, spending budgets, hooks and child tickets are not built yet.

## A complete example

Put each playbook in its own file and declare it with `definePlaybook`, the way a Vite config uses `defineConfig`:

```ts
// playbooks/echo.ts
import { definePlaybook } from '@fyllo-agent/core';

export default definePlaybook({
  id: 'echo',
  version: 1,
  description: 'Echo a chat message back',   // one line; the router sees it

  // What starts it. Pure and fast: no LLM, no network.
  match(trigger, admission) {
    if (trigger.kind !== 'message') return 'no';
    if (trigger.text.startsWith('!echo')) return 'start';       // create a ticket directly
    if (trigger.text.includes('echo')) return 'candidate';     // ask the Router
    return 'no';
  },
  mode: 'auto',          // 'off' | 'observe' | 'auto': how inferred starts are handled
  priority: 'normal',    // required; scheduling by priority is not implemented yet

  instructions: 'Report ready at echoed with the text after !echo as both echo_text evidence and the message. When the person replies, report done.',

  initialStage: 'received',
  stages: {
    received: { description: 'Read the request', next: ['echoed', 'gave_up'] },
    echoed:   { description: 'Echo posted', next: ['done'], evidence: ['echo_text'] },
    done:     { description: 'Finished', next: [], terminal: 'done' },
    gave_up:  { description: 'Could not echo', next: [], terminal: 'dropped' },
  },

  communication: { ack: 'none', progress: 'none', maxWords: 50 },
});
```

Then pass the playbooks to the framework:

```ts
import { createFramework } from '@fyllo-agent/core';
import echo from './playbooks/echo.js';

const fyllo = createFramework({ /* store, runtime, sources, gate, */ playbooks: [echo] });
```

`definePlaybook` returns the object unchanged, typed as a `Playbook`. Apart from tool resolution in `createFramework`, Fyllo doesn't check playbooks: keep to the [rules](#rules). Fyllo ships no ready-made playbooks: a playbook is your team's policy. Start from an example instead, such as [the GitHub bug-fix playbook](connecting-github.md#example-a-bug-fix-playbook), and change it to fit.

## Matching

`match(trigger, admission)` runs for every Trigger that passed the Gate and that no ticket owns. Inspect `trigger.kind`, `trigger.data` (structured facts the Source put there) and `admission.strength` (`'explicit'` or `'inferred'`). Return:

| Return | Meaning |
|---|---|
| `'start'` | Create a ticket without the router |
| `'candidate'` | Maybe; the router decides |
| `'no'` | Not this playbook |

The framework combines the results of all playbooks:

| Results | What happens |
|---|---|
| Exactly one `start`, even with other candidates | A ticket is created (subject to `mode` for inferred admissions) |
| Several `start`, or no `start` and at least one `candidate` | The Trigger waits for the router with the candidate playbooks |
| All `no`, admission `explicit` and the agent was addressed | The Trigger waits for the router with the whole catalog |
| All `no`, otherwise | Decision `ignore` |

A message from a person on a thread that an open ticket owns (the thread the ticket started on) belongs to that ticket and skips matching. If it is really a new request, the worker hands it back with `handback`, and then it goes through matching like any other message.

Routing uses the configured runtime automatically. The Router can `ignore` or `accept` with a Playbook from the candidate list. It sees your `description`, not your Worker instructions: describe when the Playbook applies. Its choice goes through the same `mode` check as a deterministic `start`. See [routing and timeouts](reference/core/engine.md#routing).

## Ending and resuming a Ticket

Use `endOn` when a Source event settles the work without another Worker turn. The rule runs once per subscribed open Ticket on each new Trigger, including context Threads, before the Gate decides whether to start **new** work. Check structured facts supplied by the Source, not the words of a comment. For example, if your Source records a review id on the opening Trigger and on each review event:

```ts
import type { Playbook } from '@fyllo-agent/core';

const endOn: Playbook['endOn'] = (trigger, ticket) => {
  const review = ticket.data.reviewId;
  if (typeof review !== 'string' || trigger.data?.reviewId !== review) return null;
  if (trigger.kind === 'review.approved') return 'done';
  if (trigger.kind === 'review.closed') return 'closed';
  return null;
};
```

Add `endOn` to the Playbook object. Return `null` to deliver normally, or `'done'`, `'closed'` or `'dropped'` to record the Input and end the Ticket without asking the Worker for a report. The session closes and the Workspace is destroyed after the current turn, immediately if idle.

A human Trigger on an `owner` Thread can resume a Ticket less than 14 days after it ended, unless it was `stopped`. Bots, systems and context Subscriptions cannot resume it. The engine also checks `endOn` on the ended Ticket: a follow-up that would itself end the work does not revive it. An open owner takes precedence. If no owner claims the Trigger, normal routing applies.

The person following up must pass the current Gate (`explicit` or `inferred`). They need not be the original requester. Fyllo then checks the **original Trigger** against the current Gate. An explicit grant cannot be downgraded, and an inferred grant requires `mode: 'auto'`. Fyllo looks up the original Playbook by id and replays matching at the original strength. A direct start must still be the sole `start`; a Router choice can also qualify by remaining on the candidate list.

Resume keeps the Ticket id, Mandate, Subscriptions, evidence and turn count. It keeps the stage unless terminal or missing, in which case it uses `initialStage`. The engine emits `ticket.resumed` and creates a new Assignment without repeating the acceptance acknowledgement. Unless `maxTurns` is exhausted, it prepares the Workspace and launches a fresh session with the follow-up in the [assignment card](reference/core/worker.md#prompt-assembly).

## Mode

`mode` decides what an **inferred** admission (for example a monitoring system or a person who didn't address the agent) does with a `start`. A single `start` with explicit admission bypasses `mode`. An explicit `candidate` still needs the Router; if accepted, it also bypasses `mode`.

| Mode | Inferred + `start` |
|---|---|
| `off` | Decision `ignore` |
| `observe` | Decision `would_accept`: recorded, no ticket |
| `auto` | Ticket created |

Start every proactive playbook in `observe`, review the `would_accept` decisions, then switch to `auto`.

## Worker limits

Set either limit or both on a Playbook. Omitted limits are not enforced.

```ts
limits: { maxTurns: 8, stallMs: 120_000 },
```

- `maxTurns` counts Worker turns started across all Assignments of a Ticket, including retries and follow-ups. A turn can make several model requests; [`loopRuntime.maxSteps`](reference/core/runtime.md) limits those separately. The final allowed turn can still complete the Ticket.
- `stallMs` interrupts a turn after this many milliseconds without a runtime event. Every runtime event for the Worker resets the timer. Waiting for a slot or a person's reply between turns does not count.

If a limit is reached while the Ticket is open, the Assignment ends with `endReason: 'limit_exceeded'` and `limit: 'maxTurns'` or `'stallMs'`. The Ticket stays open with activity `needs_person/blocked`. New Inputs and restarts do not start another turn.

## Stages and evidence

The worker moves the ticket between stages with the `report` protocol tool. The framework refuses a report when:

- the Report changes stage and the new stage is absent from `next` or undefined, or
- on a stage change, an evidence name required by the target stage (`evidence: [...]`) is missing from this report and from evidence attached earlier.

A refused report changes nothing; the worker gets the reason and the allowed options as the tool result.

Entering a stage with `terminal: 'done'` or `terminal: 'dropped'` ends the ticket with that outcome. A report with `state: 'dropped'` also ends it as `dropped`.

Keep stages coarse: 3–6 per playbook.

### Rules

Nothing checks these; a playbook that breaks one misbehaves at run time:

- `initialStage` and every name in `next` are stages;
- a terminal stage has no `next` stages, and a non-terminal stage has some;
- a terminal stage is reachable from `initialStage`;
- `version` and `maxWords` are positive integers; `ack: 'template'` comes with an `ackTemplate`;
- `actions` sets every level, with values allowed now (see [Tools and actions](#tools-and-actions));
- every playbook has its own `id`.

## Tools and actions

`tools` accepts definitions and names registered in `createFramework({ tools })`, in order. Missing names or conflicting definitions now throw in `createFramework` instead of waiting for launch. `actions` says what the worker may do without asking, per risk level:

```ts
definePlaybook({
  // …
  tools: ['tracker_issue_read', 'tracker_issue_close'],
  actions: { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' },   // the default
});
```

The example grants access to both tool definitions but denies the irreversible close call. `approve` also denies a call; there is no approval queue yet. See [risk levels and supported policies](giving-workers-tools.md#risk-levels-and-actions).

## Workspace

`workspace` names the kind of a workspace provider registered with `createFramework({ workspaces })`. Each Ticket gets its own Workspace. Use a unique provider kind: a missing provider fails during preparation, not at startup. The worker gets the provider's tools besides `tools`, and its description in the system prompt:

```ts
definePlaybook({
  // …
  workspace: 'git',                  // brings the workspace's tools, e.g. workspace_read_file
  tools: ['tracker_issue_read'],     // don't list the workspace's tools here
});
```

A finished ticket (`done`, `dropped`, `closed`) has its workspace destroyed; a `failed` or `stopped` one keeps it for a person to look at. See [Giving workers tools, Workspaces](giving-workers-tools.md#workspaces).

## Talking to people

`communication` controls what the framework posts on the ticket's channels (the `replyTo` addresses of the Trigger that started it):

| Field | Values |
|---|---|
| `ack` | `'template'`: post `ackTemplate(ticket)` when the ticket is created. `'worker'`: the worker is told to acknowledge the request with the `ack` tool before it starts, in its own words (naming what it will do and the result to expect). `'none'`: no acknowledgement; use it for work nobody asked for directly. |
| `progress` | `'none'`: post only results and questions. `'stage'`: also post the report's `message` on every stage change. |
| `maxWords` | Hard cap. Longer messages are cut and end with `…`. |

A report's `message` is posted when its `state` is `ready`, `blocked` or `failed`, when it has a `question`, or when `progress` is `'stage'` and the stage changed. A `question` follows the message in the same post.

A message is never posted twice: if the same text (after the `maxWords` cut, ignoring whitespace differences) was already queued or sent to a channel for this ticket, it isn't posted there again. The report is still accepted, and the worker is told. This matters after a crash, when a recovered worker may repeat its last report.

`ready` means the work waits for a person (review, merge, a decision on a result): the ticket shows `needs_person/review` until someone writes. If no person needs to act, have the worker report `progress` or move to a terminal stage.

`maxWords` counts words with `Intl.Segmenter`. Chinese and Japanese are counted per dictionary word, so 100 words is roughly 150–250 characters.

## What the worker sees

The worker's system prompt has the framework's base rules, your team section (`createFramework({ prompt: { team } })`), and then the playbook: its `description`, `instructions`, every stage with its next stages and required evidence, the word limit and the ack policy. Before every model request the framework adds the current stage, the stages allowed next with the evidence each still needs, who asked for the work and, when configured, the remaining turns.

Its tools are the protocol tools and the tools in `tools`, each with its name, `description` and input schema. Name the tools in `instructions` where the order of work matters ("read the issue with `tracker_issue_read` first").

So `instructions` doesn't need to repeat the stage map or the evidence rules. Use it for what the stages can't say: how to do the work, what to check, what a good result looks like, and when to give up.

## Versioning

Bump `version` when behavior or tool grants change, not for knowledge edits alone. The Mandate records the version at acceptance; it does **not** pin the implementation. Launch and Report validation look up the current Playbook by id. Before restarting with a changed Playbook, make sure open Tickets can still advance from their stored stages.

## Kits

A `WorkerKit` can add instructions, tools or both. Use [Markdown](reference/kit-markdown.md) for a knowledge directory, [Agent Skills](reference/kit-skills.md) for on-demand instructions, or [MCP](reference/kit-mcp.md) for a tool server.

```ts
import { markdownKnowledge } from '@fyllo-agent/kit-markdown';
import bugfix from './playbooks/bugfix.js';

const docs = await markdownKnowledge({ name: 'shop', dir: './knowledge/shop' });
const playbooks = [{ ...bugfix, version: 2, kits: [docs] }];
```

Create `knowledge/shop/index.md` first. Await kit setup before passing `playbooks` to `createFramework`. Workers see kit instructions after the Playbook instructions. The application closes any resources it opens after `fyllo.stop()`.
