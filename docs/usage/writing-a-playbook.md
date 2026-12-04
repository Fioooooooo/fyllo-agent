# Writing a playbook

A playbook defines one kind of work: what starts it, what the worker is told, and the milestones (stages) the work must pass. The rules in a playbook are enforced in code; only `instructions` is free text for the model.

> **Status (M3, in progress):** this page covers the fields available today. Correlation, workspaces, `endOn`, approvals, limits, hooks and child tickets are added in later milestones.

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
    if (trigger.text.includes('echo')) return 'candidate';     // let the router decide
    return 'no';
  },
  mode: 'auto',          // 'off' | 'observe' | 'auto': how inferred starts are handled
  priority: 'normal',    // 'urgent' | 'normal' | 'low'

  instructions: 'Post the text after "!echo" back to the person.',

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
// main.ts
import { createFramework } from '@fyllo-agent/core';
import echo from './playbooks/echo.js';

const fyllo = createFramework({ /* store, runtime, sources, gate, */ playbooks: [echo] });
```

`definePlaybook` returns the object unchanged, typed as a `Playbook`, and throws at once if the playbook breaks one of the [rules checked at startup](#rules-checked-at-startup), so the error points at the playbook's file. Fyllo ships no ready-made playbooks: a playbook is your team's policy. Start from an example instead, such as [the GitHub bug-fix playbook](connecting-github.md#example-a-bug-fix-playbook), and change it to fit.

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
| Exactly one `start` | A ticket is created (subject to `mode` for inferred admissions) |
| Several `start`, or any `candidate` | The Trigger waits for the router with the candidate playbooks |
| All `no`, admission `explicit` and the agent was addressed | The Trigger waits for the router with the whole catalog |
| All `no`, otherwise | Decision `ignore` |

A message from a person on a thread that an open ticket owns (the thread the ticket started on) belongs to that ticket and skips matching. If it is really a new request, the worker hands it back with `handback`, and then it goes through matching like any other message.

The router itself is not available yet. A Trigger waiting for it is recorded on its Thread and shows up in its disposition (`routing`), but nothing decides it.

## Mode

`mode` decides what an **inferred** admission (for example a monitoring system or a person who didn't address the agent) does with a `start`. Explicit requests always run.

| Mode | Inferred + `start` |
|---|---|
| `off` | Decision `ignore` |
| `observe` | Decision `would_accept`: recorded, no ticket |
| `auto` | Ticket created |

Start every proactive playbook in `observe`, review the `would_accept` decisions, then switch to `auto`.

## Stages and evidence

The worker moves the ticket between stages with the `report` protocol tool. The framework refuses a report when:

- `stage` is not in the current stage's `next`, or
- an evidence name required by the target stage (`evidence: [...]`) is missing from this report and from evidence attached earlier.

A refused report changes nothing; the worker gets the reason and the allowed options as the tool result.

Entering a stage with `terminal: 'done'` or `terminal: 'dropped'` ends the ticket with that outcome. A report with `state: 'dropped'` also ends it as `dropped`.

Keep stages coarse: 3–6 per playbook.

### Rules checked at startup

`definePlaybook` and `createFramework` (through `validatePlaybooks`) reject a playbook when:

- `initialStage` or a name in `next` is not a stage;
- a terminal stage has `next` stages, or a non-terminal stage has none;
- no terminal stage is reachable from `initialStage`;
- `version` is not a positive integer, `maxWords` is not a positive integer, or `ack: 'template'` has no `ackTemplate`;
- `tools` holds a malformed tool name, a protocol tool (`report`, `ack`, `handback`, `read`) or a name twice;
- `actions` misses a level or uses a value not allowed yet (see [Tools and actions](#tools-and-actions));
- two playbooks share an `id`, or `tools` names a tool that isn't registered with `createFramework({ tools })` (both checked by `createFramework` only).

## Tools and actions

`tools` lists, by name, the host tools the worker gets besides the protocol tools. Register the tools themselves with `createFramework({ tools })`. `actions` says what the worker may do without asking, per risk level:

```ts
definePlaybook({
  // …
  tools: ['tracker_issue_read', 'tracker_issue_comment'],
  actions: { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' },   // the default
});
```

| Level | Allowed values now |
|---|---|
| `read` | `'auto'` |
| `draft` | `'auto'` |
| `reversible` | `'auto'` or `'deny'` |
| `irreversible` | `'deny'` |

Without `actions`, a playbook gets the default above: its workers may create what a person reviews, nothing that changes live state. A refused call never runs; the worker gets the reason as the tool result. `'approve'` is not available yet, and a playbook that uses it is refused at startup. `actions` always comes from your current configuration, also for tickets accepted under an older `version`. How to define tools and choose their risk: [Giving workers tools](giving-workers-tools.md).

## Workspace

`workspace` names the kind of a workspace provider registered with `createFramework({ workspaces })`. Each ticket gets its own workspace, prepared before the worker starts and released when the ticket ends. The worker gets the provider's tools besides `tools`, and its description in the system prompt:

```ts
definePlaybook({
  // …
  workspace: 'git',                  // brings the workspace's tools, e.g. workspace_read_file
  tools: ['tracker_issue_read'],     // don't list the workspace's tools here
  builtinTools: [],                  // a harness runtime's own tools (shell, edit); needs `workspace`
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

A report's `message` is posted when its `state` is `ready`, `blocked` or `failed`, when it has a `question`, or when `progress` is `'stage'` and the stage changed. A `question` is posted after the message.

A message is never posted twice: if the same text (after the `maxWords` cut, ignoring whitespace differences) was already queued or sent to a channel for this ticket, it isn't posted there again. The report is still accepted, and the worker is told. This matters after a crash, when a recovered worker may repeat its last report.

`ready` means the work waits for a person (review, merge, a decision on a result): the ticket shows `needs_person/review` until someone writes. If no person needs to act, have the worker report `progress` or move to a terminal stage.

`maxWords` counts words with `Intl.Segmenter`. Chinese and Japanese are counted per dictionary word, so 100 words is roughly 150–250 characters.

## What the worker sees

The worker's system prompt has the framework's base rules, your team section (`createFramework({ prompt: { team } })`), and then the playbook: its `description`, `instructions`, every stage with its next stages and required evidence, the word limit and the ack policy. Before every model request the framework adds the current stage, the stages allowed next with the evidence each still needs, and who asked for the work.

Its tools are the protocol tools and the tools in `tools`, each with its name, `description` and input schema. Name the tools in `instructions` where the order of work matters ("read the issue with `tracker_issue_read` first").

So `instructions` doesn't need to repeat the stage map or the evidence rules. Use it for what the stages can't say: how to do the work, what to check, what a good result looks like, and when to give up.

## Versioning

Bump `version` on every change. Each ticket records the version it was accepted under in its Mandate.
