import type { CommandOf } from '../core/commands.js';
import { type ActionPolicy, actionFor, RISKS, type Risk } from '../domain/actions.js';
import type { TicketId } from '../domain/common.js';
import type { Playbook } from '../domain/playbook.js';
import type { TicketInfo } from '../domain/ticket.js';
import { TOOL_TEXT_INLINE_MAX } from '../domain/tool-call.js';
import { errorMessage } from '../spi/errors.js';
import type { Logger } from '../spi/logger.js';
import type { JsonSchema, ToolBinding, ToolResult } from '../spi/runtime.js';
import type { SecretResolver } from '../spi/secrets.js';
import type { PageRequest, ReadPage } from '../spi/source.js';
import type { StandardSchemaV1 } from '../spi/standard-schema.js';
import type { ToolDefinition } from '../spi/tools.js';
import type { WorkspaceHandle, WorkspaceProvider } from '../spi/workspace.js';
import type { Redactor } from './redact.js';

/** A host tool checked at startup, with its input converted once. */
export interface PreparedTool {
  definition: ToolDefinition;
  inputSchema: JsonSchema;
}

/**
 * Converts every tool's input once and lists each Playbook's tools: its `tools` (registry names
 * or definitions), then its kits' tools, then its Workspace's tools. A repeated definition keeps
 * its first place.
 */
export function resolveTools(options: {
  tools: readonly ToolDefinition[];
  playbooks: readonly Playbook[];
  workspaces: readonly WorkspaceProvider[];
}): Map<string, PreparedTool[]> {
  const prepared = new Map<ToolDefinition, PreparedTool>();
  function prepare(definition: ToolDefinition): PreparedTool {
    let tool = prepared.get(definition);
    if (!tool) {
      const inputSchema = definition.input['~standard'].jsonSchema.input({
        target: 'draft-07',
        libraryOptions: definition.jsonSchemaOptions,
      }) as JsonSchema;
      tool = { definition, inputSchema };
      prepared.set(definition, tool);
    }
    return tool;
  }
  // Every registered tool converts at startup, also one no Playbook names yet.
  const registry = new Map(options.tools.map((tool) => [tool.name, prepare(tool).definition]));
  const workspaces = new Map(options.workspaces.map((w) => [w.kind, w.tools ?? []]));
  const byPlaybook = new Map<string, PreparedTool[]>();
  for (const playbook of options.playbooks) {
    const definitions = new Set<ToolDefinition>();
    for (const entry of playbook.tools ?? []) {
      const definition = typeof entry === 'string' ? registry.get(entry) : entry;
      if (!definition)
        throw new Error(
          `playbook '${playbook.id}': tool '${entry}' is not registered in createFyllo({ tools })`,
        );
      definitions.add(definition);
    }
    for (const kit of playbook.kits ?? [])
      for (const tool of kit.tools ?? []) definitions.add(tool);
    if (playbook.workspace !== undefined)
      for (const tool of workspaces.get(playbook.workspace) ?? []) definitions.add(tool);
    byPlaybook.set(playbook.id, [...definitions].map(prepare));
  }
  return byPlaybook;
}

/** How an ended call is recorded; see `ToolCallEnded`. */
export type ToolCallEnd = Omit<CommandOf<'ToolCallEnded'>, 'type' | 'ticket' | 'n'>;

/** The tool call ledger of one ticket (design 04, "Observability"). */
export interface ToolLedger {
  /**
   * Records a call as started: before it runs, after its arguments were validated and
   * classified (`risk`). Returns its number, or `undefined` if not recorded.
   */
  start(tool: string, args: unknown, risk?: Risk): Promise<number | undefined>;
  end(n: number, ended: ToolCallEnd): Promise<void>;
}

interface BindOptions {
  ticketId: TicketId;
  /** The ticket as it is now. */
  ticket(): Promise<TicketInfo>;
  /** The playbook's current action policy. */
  actions(): ActionPolicy;
  ledger: ToolLedger;
  log: Logger;
  /** `ToolContext.secrets`. */
  secrets: SecretResolver;
  /** `ToolContext.workspace`: the ticket's prepared workspace, if its playbook has one. */
  workspace?: WorkspaceHandle;
  /** `ToolContext.sources`, with the call's signal. */
  sources: {
    read(resource: string, page: PageRequest | undefined, signal: AbortSignal): Promise<ReadPage>;
  };
  /** Applied to what is stored and what the model sees. */
  redactor: Redactor;
}

/**
 * The binding a session sees for a host tool. Each call (after the runtime's guard allowed
 * it): validate the arguments → compute the risk from the validated value → apply the action
 * policy → record the start in the ledger → `invoke` → record the end. Every call is
 * recorded, also one that never runs. Invalid arguments, refusals and
 * failures are tool errors the model can act on. A result over `TOOL_TEXT_INLINE_MAX`
 * characters reaches the model cut, with a `read` pointer to the whole.
 */
export function bindTool(tool: PreparedTool, options: BindOptions): ToolBinding {
  const { definition } = tool;
  const { log } = options;
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: tool.inputSchema,
    async invoke(args, call) {
      /**
       * Records the call as started, then as ended with `ended`, and caps the text for the
       * model. Calls that never run are started and ended at once.
       */
      const record = async (
        risk: Risk | undefined,
        ended: Omit<ToolCallEnd, 'args'>,
        result: ToolResult,
      ) => {
        const n = await options.ledger.start(definition.name, args, risk);
        return finish(n, ended, result);
      };
      const finish = async (
        n: number | undefined,
        ended: Omit<ToolCallEnd, 'args'>,
        result: ToolResult,
      ) => {
        // Before anything is kept or shown: the stored record is readable by the model later.
        const { redactor } = options;
        const safe: Omit<ToolCallEnd, 'args'> = { ...ended };
        if (safe.text !== undefined) safe.text = redactor.text(safe.text);
        if (safe.issues) {
          safe.issues = safe.issues.map((issue) => ({
            ...issue,
            message: redactor.text(issue.message),
          }));
        }
        if (safe.data !== undefined) safe.data = redactor.deep(safe.data);
        if (n !== undefined) {
          try {
            await options.ledger.end(n, { args, ...safe });
          } catch (error) {
            log.error('tool call not recorded', {
              tool: definition.name,
              n,
              error: errorMessage(error),
            });
          }
        }
        const text = capForModel(redactor.text(result.text), options.ticketId, n);
        const shown: ToolResult = { ...result, text };
        if (result.data !== undefined) shown.data = redactor.deep(result.data);
        return shown;
      };
      const failure = (error: unknown, risk?: Risk) => {
        const text = `The tool failed: ${errorMessage(error)}`;
        log.warn('tool failed', { tool: definition.name, error: errorMessage(error) });
        return {
          ended: { outcome: 'failed', text, ...(risk ? { risk } : {}) } as const,
          result: { text, isError: true },
        };
      };

      // Validation, risk and policy have no side effects; they run before anything is recorded.
      let validated: StandardSchemaV1.Result<unknown>;
      try {
        validated = await definition.input['~standard'].validate(args);
      } catch (error) {
        const { ended, result } = failure(error);
        return record(undefined, ended, result);
      }
      if (validated.issues) {
        const issues = validated.issues.map((issue) => {
          const path = formatPath(issue);
          return path === '' ? { message: issue.message } : { message: issue.message, path };
        });
        const text = [
          `Invalid arguments for '${definition.name}'; nothing ran. Fix these and call it again:`,
          ...validated.issues.map((issue) => `- ${formatIssue(issue)}`),
        ].join('\n');
        return record(undefined, { outcome: 'invalid', issues, text }, { text, isError: true });
      }

      const risk = riskOf(definition, validated.value, log);
      if (actionFor(options.actions(), risk) === 'deny') {
        const text = `Not allowed: this call to '${definition.name}' has risk '${risk}', and this playbook does not allow ${risk} actions. Nothing ran.`;
        return record(risk, { outcome: 'denied', risk, text }, { text, isError: true });
      }

      // No unrecorded side effects: if the ledger can't record the call, it doesn't run.
      const n = await options.ledger.start(definition.name, args, risk);
      let output: ToolResult;
      const signal = call?.signal ?? new AbortController().signal;
      try {
        output = await definition.invoke(validated.value, {
          ticket: await options.ticket(),
          signal,
          log,
          secrets: options.secrets,
          sources: { read: (resource, page) => options.sources.read(resource, page, signal) },
          redact: (text) => options.redactor.text(text),
          ...(options.workspace ? { workspace: options.workspace } : {}),
        });
      } catch (error) {
        const { ended, result } = failure(error, risk);
        return finish(n, ended, result);
      }
      if (typeof output?.text !== 'string') {
        const { ended, result } = failure(
          new Error(`tool '${definition.name}' returned no text`),
          risk,
        );
        return finish(n, ended, result);
      }
      const ended: Omit<ToolCallEnd, 'args'> = {
        outcome: output.isError ? 'error' : 'ok',
        risk,
        text: output.text,
      };
      if (output.data !== undefined) ended.data = output.data;
      return finish(n, ended, output);
    },
  };
}

/** The text the model gets: cut at `TOOL_TEXT_INLINE_MAX`, with a pointer to the whole. */
function capForModel(text: string, ticket: TicketId, n: number | undefined): string {
  if (text.length <= TOOL_TEXT_INLINE_MAX) return text;
  const where = n === undefined ? '' : ` The whole result: read ticket/${ticket}/tool/${n}`;
  const half = TOOL_TEXT_INLINE_MAX / 2;
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}\n… (${text.length} chars)${where}`;
}

/** The tool decides, not the model. Unknown means irreversible. */
function riskOf(tool: ToolDefinition, args: unknown, log: Logger): Risk {
  if (typeof tool.risk !== 'function') return tool.risk;
  try {
    const risk = tool.risk(args);
    if (RISKS.includes(risk)) return risk;
    log.warn('tool risk is not a risk level; treating the call as irreversible', {
      tool: tool.name,
      risk: String(risk),
    });
  } catch (error) {
    log.warn('tool risk failed; treating the call as irreversible', {
      tool: tool.name,
      error: errorMessage(error),
    });
  }
  return 'irreversible';
}

/** `items[0].name: Expected string`; an issue without a path is its message alone. */
export function formatIssue(issue: StandardSchemaV1.Issue): string {
  const path = formatPath(issue);
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

/** `items[0].name`, or `''` for an issue without a path. */
function formatPath(issue: StandardSchemaV1.Issue): string {
  let path = '';
  for (const segment of issue.path ?? []) {
    const key = typeof segment === 'object' && segment !== null ? segment.key : segment;
    if (typeof key === 'number') path += `[${key}]`;
    else path += path === '' ? String(key) : `.${String(key)}`;
  }
  return path;
}
