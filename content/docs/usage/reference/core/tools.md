# Tools and secrets

[Core reference](../core.md) · `@fyllo-agent/core`

For built-in `report`, `ack`, `handback`, `read`, `follow_thread` and `unfollow_thread`, see [Worker protocol](worker.md).

## Host tools

Guide: [Giving workers tools](../../giving-workers-tools.md).

### `ToolDefinition<A>`

```ts
interface ToolDefinition<A = any> {
  name: string;                                // ^[a-zA-Z0-9_-]{1,64}$; unique, not a protocol tool name
  description: string;                         // for the model
  input: ToolInput<A>;                         // Standard Schema + Standard JSON Schema
  jsonSchemaOptions?: Record<string, unknown>; // `libraryOptions` for the JSON Schema conversion
  risk: Risk | ((args: A) => Risk);            // from the validated arguments; throws or no level → 'irreversible'
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
}

type Risk = 'read' | 'draft' | 'reversible' | 'irreversible';
type ToolInput<A> = StandardSchemaV1<unknown, A> & StandardJSONSchemaV1<unknown, A>;

interface ToolContext {
  ticket: TicketInfo;
  workspace?: WorkspaceHandle;   // the ticket's prepared workspace, when its playbook has one
  signal: AbortSignal;
  log: Logger;
  secrets: SecretResolver;
  // 'source/<id>/<ref>' with the worker's scope: the same page the worker's `read` gets
  sources: { read(resource: string, page?: PageRequest): Promise<ReadPage> };
  // the framework's redaction (known secrets, token patterns), for text the tool
  // publishes; tool arguments are the model's and are not redacted
  redact(text: string): string;
}
interface ToolResult {
  text: string;
  isError?: boolean;
  data?: unknown;           // kept in the tool call ledger when it is a document
}
```

Each call: the session's guard checks the tool belongs to this Worker → `input['~standard'].validate(args)` (issues go back to the model as a tool error, with paths) → the risk from the validated value → the playbook's `actions` (`deny` is a tool error) → `invoke(value, ctx)`. `createFyllo` converts each input once at startup with `jsonSchema.input({ target: 'draft-07', libraryOptions: jsonSchemaOptions })` and refuses to start when that throws.

`StandardSchemaV1`, `StandardJSONSchemaV1` and `StandardTypedV1` are exported as types, copied from `@standard-schema/spec` 1.1.0 (MIT), so `@fyllo-agent/core` needs no dependency for them.

### `toolInput<A>({ jsonSchema, validate }): ToolInput<A>`

A tool input without a schema library. `jsonSchema` is a draft-07 JSON Schema for the model; `validate(value)` returns `{ value }` or `{ issues: [{ message, path? }] }` (`ToolInputIssue`). The converter returns a copy of your schema without translating it to another dialect.

### `readDocument(root, path): Promise<ToolResult>`

Reads documents under a host directory, for a tool that serves them to the Worker. `@fyllo-agent/kit-skills` uses it. Give `root` as a real path (`await realpath(dir)` from `node:fs/promises`); `path` is relative to it.

- A file returns its text as it is now.
- A directory returns its files, recursive and sorted, one per line, without dotfiles.
- A path that leaves `root`, also through a symlink, returns a tool error.
- A missing path throws.

Core caps long results and gives the Worker a `read` pointer.

### Secrets and redaction

Guide: [Giving workers tools, Secrets](../../giving-workers-tools.md#secrets).

```ts
interface SecretResolver {
  get(name: string): Promise<string>;   // throws when the name isn't configured
}

const REDACTED: '[REDACTED]';
```

`createFyllo({ secrets })` takes a `Record<string, string>`; its values join the redaction set at startup (values under 8 characters are skipped with a warning). `ToolContext.secrets` is a `SecretResolver` over it: `get` of a name that isn't configured (or whose value is empty) throws `secret '<name>' is not configured`. The built-in token patterns are listed in [Giving workers tools, Secrets](../../giving-workers-tools.md#secrets). Known values are matched as they are, URL-encoded and JSON-escaped. Redaction applies to everything handed to a session (prompt sections, cards, Inputs, every tool result and thrown tool error), before any text is cut for a preview, a `read` page or the result cap, to the stored tool call record (`text`, `issues`, `data`), to outgoing messages before the word limit and again before `Source.send`, and to what a tool passes to `ToolContext.redact`. It does not apply to raw tool arguments, stored Triggers and Threads, or logs. Redacting text twice gives the same text.
