import type { Risk } from '../domain/actions.js';
import type { TicketInfo } from '../domain/ticket.js';
import type { Logger } from './logger.js';
import type { JsonSchema, ToolResult } from './runtime.js';
import type { SecretResolver } from './secrets.js';
import type { PageRequest, ReadPage } from './source.js';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from './standard-schema.js';
import type { WorkspaceHandle } from './workspace.js';

/**
 * A tool's input schema: it validates (Standard Schema) and converts to JSON Schema (Standard
 * JSON Schema). Zod 4.2+ and ArkType 2.1.28+ schemas are both; Valibot's are after
 * `toStandardJsonSchema(schema)` from `@valibot/to-json-schema`; `toolInput()` builds one by
 * hand.
 */
export type ToolInput<A> = StandardSchemaV1<unknown, A> & StandardJSONSchemaV1<unknown, A>;

/** A host tool: runs in the framework process, where credentials stay out of the model's reach. */
// biome-ignore lint/suspicious/noExplicitAny: a list of tools mixes argument types.
export interface ToolDefinition<A = any> {
  /** Matches `^[a-zA-Z0-9_-]{1,64}$`; unique. Prefix it with its system: `github_open_pr`. */
  name: string;
  /** For the model: what the tool does, and constraints the schema can't show. */
  description: string;
  /** Validates the arguments, and describes them to the model as JSON Schema. */
  input: ToolInput<A>;
  /** Passed to the schema library as `libraryOptions` when converting to JSON Schema. */
  jsonSchemaOptions?: Record<string, unknown>;
  /**
   * What a call does, from its validated arguments. A function that can't tell must return
   * `irreversible`; one that throws, or returns no risk level, counts as `irreversible`.
   */
  risk: Risk | ((args: A) => Risk);
  /** Runs with the validated arguments, after the playbook's action policy allowed the call. */
  invoke(args: A, ctx: ToolContext): Promise<ToolResult>;
}

/** What a tool gets besides its arguments. */
export interface ToolContext {
  /** The ticket whose worker called the tool, as it is now. */
  ticket: TicketInfo;
  /** The ticket's workspace, when its playbook has one (`Playbook.workspace`). */
  workspace?: WorkspaceHandle;
  /** Aborts when the worker's turn is interrupted or its session closes. */
  signal: AbortSignal;
  log: Logger;
  /**
   * The application's secrets (`createFramework({ secrets })`). Use a value inside the tool and
   * never return it: the framework redacts every value resolved here from the result, but a
   * tool shouldn't rely on that.
   */
  secrets: SecretResolver;
  /**
   * Reads `source/<id>/<ref>` with the worker's scope: only refs of the ticket's Threads, the
   * page redacted and capped, like the worker's `read`. A tool that needs more calls its
   * system itself.
   */
  sources: { read(resource: string, page?: PageRequest): Promise<ReadPage> };
  /**
   * The framework's redaction (known secret values, token patterns) for text the tool publishes,
   * such as a pull request's body: the model wrote the arguments, and they are not redacted.
   */
  redact(text: string): string;
}

/** One problem with a tool's arguments, as `toolInput`'s `validate` reports it. */
export interface ToolInputIssue {
  message: string;
  /** Where in the arguments, e.g. `['items', 0, 'name']`. */
  path?: (string | number)[];
}

/**
 * A tool input without a schema library: a hand-written JSON Schema (draft-07) for the model
 * and a `validate` function for the framework. Keep the two in agreement: the model writes
 * arguments from the schema, and only what `validate` accepts reaches the tool.
 */
export function toolInput<A>(spec: {
  /** draft-07: what the model sends. */
  jsonSchema: JsonSchema;
  validate(value: unknown): { value: A } | { issues: ToolInputIssue[] };
}): ToolInput<A> {
  const convert = (options: StandardJSONSchemaV1.Options): Record<string, unknown> => {
    if (options.target !== 'draft-07') {
      throw new Error(`toolInput() holds a draft-07 schema; '${options.target}' is not supported`);
    }
    return structuredClone(spec.jsonSchema);
  };
  return {
    '~standard': {
      version: 1,
      vendor: 'fyllo',
      validate(value) {
        const result = spec.validate(value);
        return 'issues' in result ? { issues: result.issues } : { value: result.value };
      },
      jsonSchema: { input: convert, output: convert },
    },
  };
}
