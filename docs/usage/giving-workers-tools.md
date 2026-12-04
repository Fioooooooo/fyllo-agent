# Giving workers tools

A tool is a function a worker can call: read an issue, query metrics, open a pull request. Fyllo runs every tool **host-side**, in the framework's own process, not in the model's sandbox. A tool that needs a token reads it on the host and returns only its result, so credentials never reach the model.

> **Status (M3, in progress):** this page covers defining a tool, its input schema, risk levels and the playbook's `actions`. Still to come in M3: capped tool results with read pointers, the tool call ledger, secret redaction, workspaces and the tools they bring, and the GitHub tools in `@fyllo-agent/source-github`. Approvals (`approve` in `actions`) come later.

## A complete example

A tool that reads an issue from an issue tracker, with a [Zod](https://zod.dev) schema. Install Zod 4.2 or later in your application (`pnpm add zod`); Fyllo itself depends on no schema library.

```ts
// tools/tracker.ts
import type { ToolDefinition } from '@fyllo-agent/core';
import { z } from 'zod';

const issueInput = z.object({
  issue: z.number().int().min(1).describe('The issue number.'),
  withComments: z.boolean().default(false).describe('Also return the comments.'),
});

export const trackerIssueRead: ToolDefinition<z.output<typeof issueInput>> = {
  name: 'tracker_issue_read',
  description: 'Read an issue from the tracker: title, state and body, optionally its comments.',
  input: issueInput,
  risk: 'read',
  async invoke({ issue, withComments }, ctx) {
    const token = process.env.TRACKER_TOKEN;   // stays on the host
    const res = await fetch(`https://tracker.example.com/api/issues/${issue}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ctx.signal,                      // aborts when the worker's turn is interrupted
    });
    if (res.status === 404) return { text: `Issue #${issue} does not exist.`, isError: true };
    if (!res.ok) throw new Error(`tracker answered ${res.status}`);
    const body = (await res.json()) as { title: string; state: string; body: string; comments: string[] };
    const comments = withComments ? `\n\nComments:\n${body.comments.join('\n---\n')}` : '';
    return { text: `#${issue} ${body.title} (${body.state})\n\n${body.body}${comments}` };
  },
};
```

Register the tool with the framework, and give it to the workers of a playbook by name:

```ts
// main.ts
import { createFramework } from '@fyllo-agent/core';
import triage from './playbooks/triage.js';
import { trackerIssueRead } from './tools/tracker.js';

const fyllo = createFramework({
  /* store, runtime, sources, gate, */
  playbooks: [triage],
  tools: [trackerIssueRead],
});
```

```ts
// playbooks/triage.ts
import { definePlaybook } from '@fyllo-agent/core';

export default definePlaybook({
  id: 'triage',
  // …
  instructions: 'Read the issue with tracker_issue_read, then report a summary.',
  tools: ['tracker_issue_read'],
});
```

A worker gets the protocol tools (`report`, `ack`, `handback`, `read`) and the tools its playbook names, nothing else. A tool registered with the framework but not named by a playbook is never offered to that playbook's workers, and a call to it is refused.

## `ToolDefinition`

```ts
interface ToolDefinition<A = any> {
  name: string;                                // ^[a-zA-Z0-9_-]{1,64}$, unique
  description: string;                         // for the model
  input: ToolInput<A>;                         // validates, and converts to JSON Schema
  jsonSchemaOptions?: Record<string, unknown>; // passed to the schema library when converting
  risk: Risk | ((args: A) => Risk);            // 'read' | 'draft' | 'reversible' | 'irreversible'
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
}

interface ToolContext {
  ticket: TicketInfo;      // the worker's ticket as it is now: id, title, playbook, stage, status, data
  signal: AbortSignal;     // aborts when the turn is interrupted or the session closes
  log: Logger;             // the framework's logger
}

interface ToolResult {
  text: string;            // what the model reads
  isError?: boolean;       // the model sees a tool error ("not found", "conflict")
  data?: unknown;          // structured output; the model doesn't see it (for the tool call ledger, still to come)
  evidence?: { name: string; kind: 'text' | 'log' | 'url' | 'file'; value: string }[];  // not used yet
}
```

Type the definition with the schema's **output** type (`ToolDefinition<z.output<typeof input>>`), because `invoke` receives the validated, parsed value: defaults filled in, transforms applied.

- **`description`** is all the model knows about when and how to use the tool. Say what it does, what it returns, and any constraint the schema can't express (see below).
- **`invoke`** gets the validated arguments. Return `{ text }`. For an expected failure the model can act on (not found, a conflict, a precondition), return `{ text, isError: true }`. Throw only for unexpected failures; the model then sees `The tool failed: <message>`.
- **Pass `ctx.signal`** to `fetch`, child processes and anything else that can take long, so an interrupted turn stops the tool.

## Input schemas

`input` must implement two interfaces from [Standard Schema](https://standardschema.dev): `StandardSchemaV1` to validate the arguments, and `StandardJSONSchemaV1` to describe them to the model. One schema serves both, so what the model is told and what is checked can't drift apart.

| Library | How |
|---|---|
| Zod 4.2+ | Any schema: `input: z.object({ … })` |
| ArkType 2.1.28+ | Any type: `input: type({ … })` |
| Valibot 1.x | Wrap it: `input: toStandardJsonSchema(v.object({ … }))` from `@valibot/to-json-schema` 1.5+ |
| No library | `toolInput({ jsonSchema, validate })` from `@fyllo-agent/core` (below) |

**What the model sees.** At startup, `createFramework` converts each tool's input once: `input['~standard'].jsonSchema.input({ target: 'draft-07', libraryOptions: jsonSchemaOptions })`. It uses the *input* side, so the model sees what it may send:

- A field with a default is optional (`withComments` above).
- A transform is described by what it accepts. `z.string().transform((s) => new Date(s))` appears as a string; `invoke` gets the `Date`.

**What the schema can't show.** Some checks have no JSON Schema form, and libraries handle them differently:

| Case | Zod | ArkType | Valibot |
|---|---|---|---|
| A custom check (`refine`, `narrow`, `check`) | left out of the schema | left out of the schema | conversion throws, unless `jsonSchemaOptions: { errorMode: 'ignore' }` |
| A `Date` field | conversion throws | an empty schema `{}` | conversion throws |

Validation still enforces all of it. Tell the model about such constraints in `description` ("`branch` must not be `main`"). For dates, accept an ISO string and transform it.

**When conversion fails, the framework doesn't start.** `createFramework` throws, naming the tool and the library's message:

```
Invalid Fyllo configuration:
- tool 'events_since': input can't be converted to JSON Schema: Date cannot be represented in JSON Schema
```

The same happens for an `input` that isn't a Standard Schema with a JSON Schema converter, for example a Zod 3 schema.

**Without a library**, write the JSON Schema (draft-07) and a validator yourself with `toolInput`:

```ts
import { type ToolDefinition, toolInput } from '@fyllo-agent/core';

interface CloseArgs { issue: number }

const closeInput = toolInput<CloseArgs>({
  jsonSchema: {
    type: 'object',
    properties: { issue: { type: 'integer', minimum: 1, description: 'The issue number.' } },
    required: ['issue'],
    additionalProperties: false,
  },
  validate(value) {
    const issue = (value as { issue?: unknown } | null)?.issue;
    return typeof issue === 'number' && Number.isInteger(issue) && issue >= 1
      ? { value: { issue } }
      : { issues: [{ message: 'expected an integer ≥ 1', path: ['issue'] }] };
  },
});

export const trackerIssueClose: ToolDefinition<CloseArgs> = {
  name: 'tracker_issue_close',
  description: 'Close an issue.',
  input: closeInput,
  risk: 'irreversible',   // notifies its watchers: can't be taken back
  async invoke({ issue }) { /* … */ return { text: `Closed #${issue}.` }; },
};
```

Keep the two in agreement: the model writes arguments from `jsonSchema`, and only what `validate` accepts reaches `invoke`. `toolInput` supports the `draft-07` target only.

## What happens on each call

1. **Available?** The tool must be one the playbook names. Otherwise: `Not allowed: tool '<name>' is not available`.
2. **Valid?** The framework validates the raw arguments. If there are issues, nothing runs, and the model gets a tool error listing each one, so it can correct the call:
   ```
   Invalid arguments for 'tracker_issue_read'; nothing ran. Fix these and call it again:
   - issue: Invalid input: expected number, received string
   ```
3. **Which risk?** The tool's `risk`, or `risk(args)` with the validated arguments.
4. **Allowed?** The playbook's `actions` decides for that risk level (below). If it's `deny`, nothing runs, and the model gets: `Not allowed: this call to '<name>' has risk 'irreversible', and this playbook does not allow irreversible actions. Nothing ran.`
5. **Run.** `invoke(validatedArgs, ctx)`. Its `text` goes to the model.

Every refusal is a tool error the model reads and can act on; none of them fails the turn.

## Risk levels and `actions`

Every tool declares what its calls do:

| Risk | Meaning | Examples |
|---|---|---|
| `read` | No side effects outside the framework | query metrics or logs, read files or issues |
| `draft` | Creates something a person reviews before it has effect | push a branch, open a pull request, comment on an issue |
| `reversible` | Changes live state, and can be undone | restart a service, scale, roll back a deploy, toggle a feature flag |
| `irreversible` | Can't be undone, or has external consequences | merge to main, delete data, close an issue that notifies people, email customers |

A playbook's `actions` says what its workers may do at each level:

```ts
definePlaybook({
  // …
  actions: { read: 'auto', draft: 'auto', reversible: 'auto', irreversible: 'deny' },
});
```

| Level | Allowed values now |
|---|---|
| `read` | `'auto'` |
| `draft` | `'auto'` |
| `reversible` | `'auto'` or `'deny'` |
| `irreversible` | `'deny'` |

`auto` runs the call; `deny` refuses it. **Without `actions`**, a playbook gets `read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny'`: its workers may create what a person reviews, and nothing that changes live state. `'approve'` (a person approves the exact call before the framework runs it) is part of the `ActionPolicy` type but not available yet: a playbook that uses it is refused at startup.

The policy that applies is always the one in your current configuration, also for tickets started under an older playbook version, so tightening `actions` takes effect at the next restart.

**Risk that depends on the arguments.** When one tool does things of different risk, compute it from the validated arguments:

```ts
risk: ({ command }) =>
  command === 'status' ? 'read' : command === 'restart' ? 'reversible' : 'irreversible',
```

The tool decides, never the model. **Unknown means irreversible:** if your function can't classify the arguments, return `'irreversible'`. A risk function that throws, or returns anything that isn't a risk level, makes the call `irreversible` too, and the framework logs a warning.

Be honest with the levels: `draft` is only right when a person reviews the result before it has any effect. A comment on an issue is `draft`; a comment that triggers a deployment bot is not.

## Names

A tool name matches `^[a-zA-Z0-9_-]{1,64}$`: letters, digits, `_` and `-`, at most 64 characters. Model APIs enforce this; OpenAI's refuses dots. Names are unique across all tools, and the protocol tool names `report`, `ack`, `handback` and `read` are taken.

Prefix a tool with its system and put the object before the verb: `tracker_issue_read`, `metrics_query`, `github_open_pr`. The model sees tools from several systems at once, and the prefix keeps them apart.

## Checked at startup

`createFramework` refuses to start, listing every problem, when:

- a tool name breaks the naming rule, two tools share a name, or a tool uses a protocol tool's name;
- a tool's `input` isn't a Standard Schema, or can't be converted to JSON Schema;
- a tool has an empty `description` or a `risk` that is neither a risk level nor a function;
- a playbook names a tool that isn't registered.

`definePlaybook` already refuses a playbook whose `tools` holds a malformed name, a protocol tool or a name twice, and one whose `actions` uses a value not allowed yet.

## Testing a tool

Validation and the action policy run before `invoke`, so you can test them with a scripted model and `loopRuntime` without tokens and without touching the system behind the tool:

```ts
// tools.test.ts
import { allowlistGate, createFramework, loopRuntime } from '@fyllo-agent/core';
import { cliSource, memoryStore, scriptedModel } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import triage from './playbooks/triage.js';
import { trackerIssueClose, trackerIssueRead } from './tools/tracker.js';

test('invalid arguments and denied calls never reach the tracker', async () => {
  const model = scriptedModel([
    { toolCalls: [{ name: 'tracker_issue_read', args: { issue: 'seven' } }] },
    { toolCalls: [{ name: 'tracker_issue_close', args: { issue: 7 } }] },
    { text: 'I could not read or close the issue.' },
  ]);
  const runtime = loopRuntime(model, { model: { provider: 'test', id: 'm' } });
  const cli = cliSource();
  const fyllo = createFramework({
    store: memoryStore(),
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [{ ...triage, tools: ['tracker_issue_read', 'tracker_issue_close'] }],
    tools: [trackerIssueRead, trackerIssueClose],
  });
  await fyllo.start();
  await cli.say('!triage 7');   // a message your playbook's match() starts on
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.stop();

  const results = model.requests[2]?.messages.filter((m) => m.role === 'tool') ?? [];
  expect(results.map((m) => m.text)).toEqual([
    "Invalid arguments for 'tracker_issue_read'; nothing ran. Fix these and call it again:\n- issue: Invalid input: expected number, received string",
    "Not allowed: this call to 'tracker_issue_close' has risk 'irreversible', and this playbook does not allow irreversible actions. Nothing ran.",
  ]);
  expect(model.remaining()).toBe(0);
});
```

`model.requests` records every request: the tools offered (`tools`, with their JSON Schemas) and the conversation, including each tool result the model saw.

To test what `invoke` does, build the tool from a client you can replace, for example `export function trackerIssueRead(tracker: Tracker): ToolDefinition<…>`, and pass a fake tracker in tests. Call `tool.invoke(args, { ticket, signal: new AbortController().signal, log })` directly, or run it through the scripted model as above. See [Testing your application](testing.md) for the harness and the scripted model.
