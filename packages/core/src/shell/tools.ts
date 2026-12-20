import type { CommandOf } from '../core/commands.js';
import { type ActionPolicy, actionFor, RISKS, type Risk } from '../domain/actions.js';
import type { TicketId } from '../domain/common.js';
import type { Playbook } from '../domain/playbook.js';
import type { TicketInfo } from '../domain/ticket.js';
import { TOOL_TEXT_INLINE_MAX } from '../domain/tool-call.js';
import { errorMessage, PermanentError } from '../spi/errors.js';
import type { Logger } from '../spi/logger.js';
import type { JsonSchema, ToolBinding, ToolResult } from '../spi/runtime.js';
import type { SecretResolver } from '../spi/secrets.js';
import type { PageRequest, ReadPage } from '../spi/source.js';
import type { StandardSchemaV1 } from '../spi/standard-schema.js';
import type { ToolDefinition } from '../spi/tools.js';
import type { WorkspaceHandle, WorkspaceProvider } from '../spi/workspace.js';
import type { Redactor } from './redact.js';

/** A host tool checked at startup, with its input converted once. */
interface PreparedTool {
  definition: ToolDefinition;
  inputSchema: JsonSchema;
}

export const PROTOCOL_TOOL_NAMES: readonly string[] = [
  'report',
  'ack',
  'handback',
  'read',
  'follow_thread',
  'unfollow_thread',
];

export interface ResolvedTools {
  playbookTools: Map<string, { tools: PreparedTool[]; workspaceKind?: string }>;
  workspaceTools: Map<string, PreparedTool[]>;
}

function assemble(
  playbook: Playbook,
  resolve: (entry: string | ToolDefinition) => PreparedTool,
  workspaceTools: Map<string, PreparedTool[]>,
  kind: string | undefined,
  Failure: typeof Error | typeof PermanentError,
) {
  const origins = new Map(PROTOCOL_TOOL_NAMES.map((name) => [name, 'protocol']));
  const tools = new Set<PreparedTool>();
  function add(tool: PreparedTool, origin: string) {
    if (tools.has(tool)) return;
    const { name } = tool.definition;
    const previous = origins.get(name);
    if (previous)
      throw new Failure(
        `playbook '${playbook.id}': two different tools are named '${name}' (${previous}, ${origin})`,
      );
    tools.add(tool);
    origins.set(name, origin);
  }
  playbook.tools?.forEach((entry, i) => {
    add(resolve(entry), `tools[${i}]`);
  });
  for (const [i, kit] of (playbook.kits ?? []).entries()) {
    for (const [j, tool] of (kit.tools ?? []).entries())
      add(resolve(tool), `kits[${i}].tools[${j}]`);
  }
  if (kind !== undefined) {
    for (const tool of workspaceTools.get(kind) ?? []) add(tool, `workspace '${kind}'`);
  }
  return [...tools];
}

export function resolveTools(options: {
  tools: readonly ToolDefinition[];
  playbooks: readonly Playbook[];
  workspaces: readonly WorkspaceProvider[];
}): ResolvedTools {
  const prepared = new Map<ToolDefinition, PreparedTool>();
  function prepare(definition: ToolDefinition): PreparedTool {
    const cached = prepared.get(definition);
    if (cached) return cached;
    const inputSchema = definition.input['~standard'].jsonSchema.input({
      target: 'draft-07',
      libraryOptions: definition.jsonSchemaOptions,
    }) as JsonSchema;
    const tool = { definition, inputSchema };
    prepared.set(definition, tool);
    return tool;
  }
  function index(definitions: readonly ToolDefinition[], origin: string) {
    const result = new Map<string, PreparedTool>();
    for (const definition of new Set(definitions)) {
      const { name } = definition;
      if (result.has(name))
        throw new Error(`createFramework: two different tools are named '${name}' in ${origin}`);
      result.set(name, prepare(definition));
    }
    return result;
  }
  const registry = index(options.tools, 'tools');
  const workspaceTools = new Map<string, PreparedTool[]>();
  for (const { kind, tools } of options.workspaces) {
    workspaceTools.set(kind, [...index(tools ?? [], `workspace '${kind}'`).values()]);
  }
  const playbookTools: ResolvedTools['playbookTools'] = new Map();
  for (const playbook of options.playbooks) {
    const tools = assemble(
      playbook,
      (entry) => {
        if (typeof entry !== 'string') return prepare(entry);
        const tool = registry.get(entry);
        if (!tool)
          throw new Error(
            `playbook '${playbook.id}': tool '${entry}' is not registered in createFramework({ tools })`,
          );
        return tool;
      },
      workspaceTools,
      playbook.workspace,
      Error,
    );
    playbookTools.set(playbook.id, { tools, workspaceKind: playbook.workspace });
  }
  return { playbookTools, workspaceTools };
}

export function launchTools(resolved: ResolvedTools, playbook: Playbook, kind?: string) {
  const current = resolved.playbookTools.get(playbook.id) as {
    tools: PreparedTool[];
    workspaceKind?: string;
  };
  if (current.workspaceKind === kind) return current.tools;
  // Older Tickets keep their recorded Workspace. Only look up this Playbook's own tools.
  const byName = new Map(current.tools.map((tool) => [tool.definition.name, tool]));
  return assemble(
    playbook,
    (entry) => byName.get(typeof entry === 'string' ? entry : entry.name) as PreparedTool,
    resolved.workspaceTools,
    kind,
    PermanentError,
  );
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
  return `${text.slice(0, TOOL_TEXT_INLINE_MAX)}\n… (${text.length} chars)${where}`;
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
