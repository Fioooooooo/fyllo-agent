import {
  type ActionPolicy,
  actionFor,
  DEFAULT_ACTIONS,
  PROTOCOL_TOOLS,
  RISKS,
  type Risk,
  toolNameProblem,
} from '../domain/actions.js';
import type { Playbook } from '../domain/playbook.js';
import type { TicketInfo } from '../domain/ticket.js';
import type { Logger } from '../spi/logger.js';
import type { JsonSchema, ToolBinding } from '../spi/runtime.js';
import type { StandardSchemaV1 } from '../spi/standard-schema.js';
import type { ToolDefinition } from '../spi/tools.js';

/** A host tool checked at startup, with its input converted once. */
export interface PreparedTool {
  definition: ToolDefinition;
  inputSchema: JsonSchema;
}

/**
 * The startup checks for host tools (design 02, "Tools"; design 03, "Validation at startup"):
 * names follow the rule and are unique, protocol tools included; every input converts to
 * JSON Schema (draft-07, the input side); every playbook names only known tools.
 */
export function prepareTools(
  tools: readonly ToolDefinition[],
  playbooks: readonly Playbook[],
): { tools: Map<string, PreparedTool>; problems: string[] } {
  const prepared = new Map<string, PreparedTool>();
  const problems: string[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    const label = `tool '${String(tool?.name)}'`;
    const nameProblem = toolNameProblem(tool?.name);
    if (nameProblem) {
      problems.push(`${label}: ${nameProblem}`);
      continue;
    }
    if (PROTOCOL_TOOLS.includes(tool.name)) {
      problems.push(`${label}: the name belongs to a protocol tool`);
      continue;
    }
    if (names.has(tool.name)) {
      problems.push(`${label}: two tools have this name`);
      continue;
    }
    names.add(tool.name);
    const own = definitionProblems(tool);
    if (own.length > 0) {
      problems.push(...own.map((p) => `${label}: ${p}`));
      continue;
    }
    const converted = convertInput(tool);
    if ('problem' in converted) problems.push(`${label}: ${converted.problem}`);
    else prepared.set(tool.name, { definition: tool, inputSchema: converted.schema });
  }
  for (const playbook of playbooks) {
    for (const name of playbook.tools ?? []) {
      if (!names.has(name)) {
        problems.push(`playbook '${playbook.id}': tools names unknown tool '${name}'`);
      }
    }
  }
  return { tools: prepared, problems };
}

function definitionProblems(tool: ToolDefinition): string[] {
  const problems: string[] = [];
  if (typeof tool.description !== 'string' || tool.description.trim() === '') {
    problems.push('description is empty');
  }
  if (typeof tool.invoke !== 'function') problems.push('invoke is not a function');
  if (typeof tool.risk !== 'function' && !RISKS.includes(tool.risk)) {
    problems.push(`risk must be one of ${RISKS.join(', ')}, or a function returning one`);
  }
  const standard = (tool.input as Partial<StandardSchemaV1> | undefined)?.['~standard'];
  if (typeof standard?.validate !== 'function') {
    problems.push(
      'input is not a Standard Schema: use Zod 4.2+, ArkType 2.1.28+, Valibot with toStandardJsonSchema(), or toolInput()',
    );
  }
  return problems;
}

function convertInput(tool: ToolDefinition): { schema: JsonSchema } | { problem: string } {
  const converter = tool.input['~standard'].jsonSchema;
  if (typeof converter?.input !== 'function') {
    return {
      problem:
        "input can't be converted to JSON Schema (no Standard JSON Schema): use Zod 4.2+, ArkType 2.1.28+, Valibot with toStandardJsonSchema(), or toolInput()",
    };
  }
  try {
    const schema = converter.input({
      target: 'draft-07',
      libraryOptions: tool.jsonSchemaOptions,
    });
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
      return { problem: 'input converted to something that is not a JSON Schema object' };
    }
    return { schema };
  } catch (error) {
    return { problem: `input can't be converted to JSON Schema: ${errorMessage(error)}` };
  }
}

export interface BindOptions {
  /** The ticket as it is now. */
  ticket(): Promise<TicketInfo>;
  /** The playbook's current action policy. */
  actions(): ActionPolicy;
  log: Logger;
}

/**
 * The binding a session sees for a host tool. Each call (after the runtime's guard allowed
 * it): validate the arguments → compute the risk from the validated value → apply the action
 * policy → `invoke`. Invalid arguments and refusals are tool errors the model can act on.
 */
export function bindTool(tool: PreparedTool, options: BindOptions): ToolBinding {
  const { definition } = tool;
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: tool.inputSchema,
    async invoke(args, call) {
      const result = await definition.input['~standard'].validate(args);
      if (result.issues) {
        return {
          text: [
            `Invalid arguments for '${definition.name}'; nothing ran. Fix these and call it again:`,
            ...result.issues.map((issue) => `- ${formatIssue(issue)}`),
          ].join('\n'),
          isError: true,
        };
      }
      const risk = riskOf(definition, result.value, options.log);
      if (actionFor(options.actions(), risk) === 'deny') {
        return {
          text: `Not allowed: this call to '${definition.name}' has risk '${risk}', and this playbook does not allow ${risk} actions. Nothing ran.`,
          isError: true,
        };
      }
      const output = await definition.invoke(result.value, {
        ticket: await options.ticket(),
        signal: call?.signal ?? new AbortController().signal,
        log: options.log,
      });
      if (typeof output?.text !== 'string') {
        throw new Error(`tool '${definition.name}' returned no text`);
      }
      return output;
    },
  };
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
  let path = '';
  for (const segment of issue.path ?? []) {
    const key = typeof segment === 'object' && segment !== null ? segment.key : segment;
    if (typeof key === 'number') path += `[${key}]`;
    else path += path === '' ? String(key) : `.${String(key)}`;
  }
  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

/** The default policy for a playbook without `actions`. */
export function actionsOf(playbook: Playbook): ActionPolicy {
  return playbook.actions ?? DEFAULT_ACTIONS;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
