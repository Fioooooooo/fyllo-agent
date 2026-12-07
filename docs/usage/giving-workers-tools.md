# Giving workers tools

A tool is a function a worker can call: read an issue, query metrics, open a pull request. Fyllo runs every tool **host-side**, in the framework's own process, not in the model's sandbox. A tool that needs a token reads it on the host and returns only its result, so credentials never reach the model.

> **Status (M3, in progress):** this page covers defining a tool, its input schema, risk levels and the playbook's `actions`, capped results, the tool call ledger, secrets and redaction, workspaces with `@fyllo-agent/workspace-git`, and the GitHub tools (see [Connecting GitHub](connecting-github.md#the-github-tools)). Approvals (`approve` in `actions`) come later.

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
    const token = await ctx.secrets.get('TRACKER_TOKEN');   // stays on the host (see Secrets)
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
  secrets: { TRACKER_TOKEN: process.env.TRACKER_TOKEN ?? '' },   // what ctx.secrets resolves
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
  secrets: SecretResolver; // get(name): the application's secrets; see Secrets
  workspace?: WorkspaceHandle;   // the ticket's prepared workspace; see Workspaces
  sources: { read(resource: string, page?: PageRequest): Promise<ReadPage> };   // see below
  redact(text: string): string;  // the framework's redaction, for text the tool publishes
}

interface ToolResult {
  text: string;            // what the model reads
  isError?: boolean;       // the model sees a tool error ("not found", "conflict")
  data?: unknown;          // structured output for the tool call ledger; the model doesn't see it
}
```

Type the definition with the schema's **output** type (`ToolDefinition<z.output<typeof input>>`), because `invoke` receives the validated, parsed value: defaults filled in, transforms applied.

- **`description`** is all the model knows about when and how to use the tool. Say what it does, what it returns, and any constraint the schema can't express (see below).
- **`invoke`** gets the validated arguments. Return `{ text }`. For an expected failure the model can act on (not found, a conflict, a precondition), return `{ text, isError: true }`. Throw only for unexpected failures; the model then sees `The tool failed: <message>`.
- **Pass `ctx.signal`** to `fetch`, child processes and anything else that can take long, so an interrupted turn stops the tool.
- **`ctx.sources.read('source/<sourceId>/<ref>', { offset?, limit? })`** reads through a Source exactly as the worker's `read` tool does: only refs of the ticket's own threads, the page redacted and capped; anything else is `{ error: 'not_found' }`, and a failing Source `{ error: 'unavailable' }`. Use it to work on the ticket's own issue or conversation. A tool that needs anything wider (a search across a repository, say) calls its system with its own client.
- **`ctx.redact(text)`** applies the framework's redaction (see [Secrets](#secrets)) to text the tool sends out: a pull request's body, a ticket in another system. The model wrote the tool's arguments, and the framework doesn't redact them; pass everything you publish from them through `ctx.redact`.
- **A tool doesn't message people.** Messages go through `report`, the playbook's `communication` and the outbox, where the framework checks, redacts and records them. Don't write a tool that comments on an issue or posts to a channel; that would bypass all of it.
- **`data`** is kept in the tool call ledger when it is JSON values and Dates; anything else is left out, with a warning in the log.
- **A tool doesn't produce evidence.** Evidence names belong to a playbook (`test_output`), and a tool can't know which of its results is which. The worker attaches evidence with `report`, usually quoting what a tool returned.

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
5. **Recorded.** The call goes into the ticket's tool call ledger as `running`, with its raw arguments and risk. If it can't be recorded (the store is down), the tool doesn't run.
6. **Run.** `invoke(validatedArgs, ctx)`. If it throws, the model gets `The tool failed: <message>`.
7. **Result.** The ledger gets the outcome and the whole text. The model gets the text, cut at 4,000 characters (see below).

Every refusal and failure is a tool error the model reads and can act on; none of them fails the turn.

## Long results

A result longer than 4,000 characters reaches the model cut, ending with a pointer:

```
…first 4,000 characters…
… (48213 chars) The whole result: read ticket/01JD…/tool/7
```

The worker reads the rest with the `read` protocol tool, in pages of up to 20,000 characters. So return what the model needs first (the summary, the matching lines) and let the detail follow; don't truncate yourself unless the full output is useless. The framework keeps at most 1,000,000 characters of a result.

## The tool call ledger

Every host tool call is recorded, including calls that never ran:

| Outcome | Meaning |
|---|---|
| `running` | It is running now |
| `ok` | It ran and returned a result |
| `error` | It ran and returned `isError: true` |
| `failed` | It, or its validation, threw |
| `invalid` | The arguments had validation issues; it didn't run |
| `denied` | The playbook's `actions` refused it; it didn't run |
| `unavailable` | The playbook doesn't offer this tool; it didn't run |
| `interrupted` | It was running when the host stopped: it may or may not have taken effect |

- **On the ticket:** `ticket.toolCalls` lists one entry per call, `{ n, tool, risk?, outcome, at, durationMs?, chars? }`, numbered from 1.
- **The full record** (`{ id, ticket, n, tool, args, issues?, text?, data? }`, `args` as the model sent them) is in the store's `toolCalls`, by id `<ticketId>/<n>`. The worker reads it as `ticket/<id>/tool/<n>`.
- **Observers** get a `tool.called` event for every ended or interrupted call: `{ ticket, n, tool, risk?, outcome, durationMs? }`. Use it for logs and metrics.
- **After a crash,** calls still `running` become `interrupted`, and the worker's recovery note names them, with a pointer to their arguments, so it checks the outside system before calling them again. Give tools that create things a way to find what they created (a branch name, a marker in a comment), so a repeated call can notice the first one succeeded.

## Secrets

A tool that needs a credential gets it from `ctx.secrets` on the host, uses it, and returns only the result. Give the framework your secrets as a record of names and values, or as a `SecretResolver` that looks them up in a vault or KMS:

```ts
import { createFramework, type SecretResolver } from '@fyllo-agent/core';

// A record: every value is known (and redacted) from the start.
const fromEnv = {
  TRACKER_TOKEN: process.env.TRACKER_TOKEN ?? '',
  METRICS_KEY: process.env.METRICS_KEY ?? '',
};

// Or a resolver: called on every get(); a value is redacted once a tool resolved it.
const fromVault: SecretResolver = {
  async get(name) {
    const value = await vault.read(`fyllo/${name}`);   // your vault client
    if (!value) throw new Error(`secret '${name}' is not configured`);
    return value;
  },
};

const fyllo = createFramework({
  /* store, runtime, sources, gate, playbooks, tools, */
  secrets: fromEnv,            // or fromVault
  redact: {                    // optional: more to redact
    values: [process.env.MODEL_API_KEY ?? ''],   // values held outside `secrets`, e.g. the model key
    patterns: [/acme_[a-z0-9]{32}/],              // your own token formats
  },
});
```

`ctx.secrets.get(name)` of a name that isn't configured throws `secret '<name>' is not configured`; the call fails and the model sees that message, never a value. An empty string counts as not configured.

**Redaction.** The framework replaces secrets with `[REDACTED]` in:

- everything it hands the model: the system prompt and stage sections, the assignment card, Inputs, and every tool result and tool error (`read` included). A token a person pasted into an issue is redacted too;
- the tool call ledger, before it is stored (`text`, validation issues, `data`);
- every message sent to people, right before the Source sends it (a warning in the log counts the matches);
- what a tool passes through `ctx.redact(text)` before publishing it.

It recognizes:

- **Known values:** a `secrets` record's values, every value a `SecretResolver` returned since the process started, and `redact.values`; each also URL-encoded and as it appears inside a JSON string. Values shorter than 8 characters are not matched (they would cut ordinary words out of text); the log warns once per such secret.
- **Token patterns** (exported as `TOKEN_PATTERNS`): GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `sk-` API keys, AWS access key ids, Slack tokens, Google API keys, Stripe live keys, JWTs, PEM private key blocks, the credential in an `Authorization: Bearer|Basic|token` header, and the password in a URL (`https://x-access-token:[REDACTED]@github.com/…`).
- **Your patterns** in `redact.patterns`: the whole match is redacted, except a named group `keep`: `/(?<keep>X-Api-Key: )\S+/` keeps the header name. `createFramework` refuses a pattern that matches the empty string.

Not redacted: a tool's raw arguments in the ledger (the model wrote them), the Triggers and Threads your Sources record, and your own logs. Redaction is a safety net, not a design: a secret the framework doesn't know and no pattern matches gets through. Return what the model needs, never a credential, a full config file or a raw HTTP request with its headers.

## Workspaces

A workspace is where a ticket's worker works: a checkout of a repository, a scratch directory, a container. A playbook names one by `kind`; the framework prepares one per ticket before the worker starts, gives the worker the tools that come with it, and releases it when the ticket ends.

**For a git repository, use `@fyllo-agent/workspace-git`:** a checkout per ticket on its own branch, cloned from a mirror on the host, a container per ticket for its commands, optional docker compose services next to it, and the tools `workspace_list_files`, `workspace_read_file`, `workspace_search` (`read`), `workspace_write_file`, `workspace_edit_file` and `workspace_exec` (`draft`):

```ts
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/shop.git',
  isolation: { container: { image: 'my-app-dev:latest', network: 'fyllo-registries' } },   // 'none' for tests
  credentials: async () => ({ username: 'x-access-token', password: await token() }),   // host-side only
  notes: 'Run the tests with `npm test`.',
});
// createFramework({ …, workspaces: [git] }); definePlaybook({ …, workspace: 'git' })
```

Its options, what `prepare` and `release` do, each tool, the container and its image and network, docker compose services, and why `isolation: 'none'` is for tests only: [the `@fyllo-agent/workspace-git` reference](reference/workspace-git.md).

For anything else, write a `WorkspaceProvider`:

```ts
// workspaces/scratch.ts
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { ToolDefinition, WorkspaceProvider } from '@fyllo-agent/core';
import { z } from 'zod';

const ROOT = '/var/lib/my-app/workspaces';
const pathInput = z.object({ path: z.string().describe('A path relative to the workspace.') });

const scratchReadFile: ToolDefinition<z.output<typeof pathInput>> = {
  name: 'scratch_read_file',
  description: 'Read a file of your scratch workspace.',
  input: pathInput,
  risk: 'read',
  async invoke({ path }, ctx) {
    const cwd = ctx.workspace?.cwd;                        // the ticket's prepared workspace
    if (!cwd) return { text: 'No workspace is prepared.', isError: true };
    const file = resolve(cwd, path);
    if (relative(cwd, file).startsWith('..')) {
      return { text: `'${path}' is outside the workspace.`, isError: true };
    }
    return { text: await readFile(file, 'utf8') };
  },
};

export const scratchWorkspace: WorkspaceProvider = {
  kind: 'scratch',
  tools: [scratchReadFile],
  async prepare(ticket) {
    const cwd = join(ROOT, ticket.shortName);
    await mkdir(cwd, { recursive: true });               // idempotent: the same directory every time
    return {
      id: ticket.shortName,
      cwd,
      env: {},                                           // non-secret variables only
      describe: 'A scratch directory for this ticket. Read files with scratch_read_file.',
    };
  },
  async release(ticket, mode) {
    // 'destroy' when the ticket is done, dropped or closed; 'keep' when it failed or was stopped.
    if (mode === 'destroy') await rm(join(ROOT, ticket.shortName), { recursive: true, force: true });
  },
};
```

```ts
// main.ts
const fyllo = createFramework({
  /* store, runtime, sources, gate, tools, */
  playbooks: [notes],             // definePlaybook({ …, workspace: 'scratch' })
  workspaces: [scratchWorkspace],
});
```

What the framework does with it:

- **Accept:** the ticket records `workspace: { kind }`, and `prepare` runs before the worker starts. The handle is recorded on the ticket (`ticket.workspace.id`, `cwd`, `preparedAt`).
- **Every launch** (the first, a retry, after a restart) calls `prepare` again. So `prepare` must be **idempotent per ticket**: return the existing workspace, and rebuild only what is missing (a container that is gone after a reboot).
- **The worker** gets the provider's `tools` besides its playbook's `tools`, and `describe` as a `# Workspace` section of its system prompt. Each tool gets the handle as `ctx.workspace`. Workspace tools go through the same checks as any tool: validation, risk, `actions`, the ledger, redaction.
- **End:** `release(ticket, mode)` runs once the worker's last turn is over: `destroy` for outcomes `done`, `dropped` and `closed`; `keep` for `failed` and `stopped`, so a person can look at what went wrong. The ticket records `ticket.workspace.released`. `release` must be idempotent and must succeed for a ticket whose workspace was never prepared. After `keep`, a later `prepare` for the same ticket returns the kept work.
- **Failures:** throw `TransientError` (or any error) from `prepare` to retry with backoff; `PermanentError` parks it, and the ticket shows as blocked until a person looks. A handle without `id`, `describe` or `env` counts as a permanent failure.
- **`signal`** in `prepare(ticket, signal)` aborts when the engine stops; pass it to long operations (a clone, an image pull).

`ticket.shortName` (on `TicketInfo`) is made for directories, branches and project names: `<playbook>-<up to 4 title words>-<last 6 characters of the ticket id>`, e.g. `bugfix-null-pointer-on-login-7k2qpx`, lowercase ASCII letters, digits and `-`, at most 48 characters.

**Never put secrets in a workspace.** A worker's commands run there; whatever is in its files or `env` can end up in the model's context. Tools that need credentials run on the host and use `ctx.secrets` (see [Secrets](#secrets)).

`createFramework` refuses to start when two providers share a `kind`, a playbook names a `kind` no provider has, a workspace tool's name is already taken, or a playbook lists a workspace's tool in its own `tools` (set `workspace` instead).

**Built-in runtime tools.** A runtime with its own tools (a harness's shell or editor) lists them in `capabilities.builtinTools`; a playbook allows some with `builtinTools: ['shell']`. That needs a `workspace` (the tools run there), and the runtime must offer each one; otherwise `createFramework` refuses to start. `loopRuntime` has no built-in tools.

**Testing.** `fakeWorkspace()` from `@fyllo-agent/testing` is a provider with in-memory files and the tools `workspace_list_files`, `workspace_read_file` and `workspace_write_file`; `workspaceContract()` from `@fyllo-agent/testing/contract` checks your own provider's lifecycle. See [the testing reference](reference/testing.md#fakeworkspaceoptions-fakeworkspace).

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

To test what `invoke` does, build the tool from a client you can replace, for example `export function trackerIssueRead(tracker: Tracker): ToolDefinition<…>`, pass a fake tracker in tests, and call `invoke` directly with a context from `toolContext()`:

```ts
// tools/tracker.test.ts
import { TEST_TICKET, toolContext } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import { fakeTracker } from './fake-tracker.js';
import { trackerIssueRead } from './tracker.js';

test('reads the issue', async () => {
  const tracker = fakeTracker({ 7: { title: 'Login fails' } });
  const tool = trackerIssueRead(tracker);
  const result = await tool.invoke(
    { issue: 7 },
    toolContext({ secrets: { get: async () => 'test-token-1' } }),
  );
  expect(result.text).toContain('Login fails');
  expect(tracker.reads).toEqual([{ issue: 7, ticket: TEST_TICKET.id }]);
});
```

`toolContext(overrides?)` gives the test ticket (`TEST_TICKET`), a fresh signal, a silent logger, no secrets (`get` throws), Source reads that find nothing, no workspace, and a `redact` that changes nothing; override any field. Calling `invoke` directly skips validation, so pass arguments in their validated shape. See [Testing your application](testing.md) for the harness and the scripted model.
