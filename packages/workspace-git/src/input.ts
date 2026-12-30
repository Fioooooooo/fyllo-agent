import { type ToolInputIssue, toolInput } from '@fyllo-agent/core';

export type GitInput = { repository?: string; dir?: string } & (
  | { action: 'clone'; from?: { branch: string } }
  | { action: 'fetch'; from: { branch: string } }
  | { action: 'switch' | 'push'; to: { branch: string } }
);

export interface ExecInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extra(
  args: Record<string, unknown>,
  allowed: string[],
  path: string[] = [],
): ToolInputIssue[] {
  return Object.keys(args)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ path: [...path, key], message: 'unknown field' }));
}

export function segment(name: unknown): name is string {
  return (
    typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !name.includes('/')
  );
}

// Git checks ref syntax. Exclude special names and wildcard refspecs here.
function branch(name: unknown): boolean {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== 'HEAD' &&
    !name.startsWith('-') &&
    !name.includes('*')
  );
}

const ref = {
  type: 'object',
  properties: { branch: { type: 'string', minLength: 1, description: 'Literal Git branch name.' } },
  required: ['branch'],
  additionalProperties: false,
};

const fromActions = ['clone', 'fetch'];
const actions = [...fromActions, 'switch', 'push'];
export const gitInput = toolInput<GitInput>({
  jsonSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: actions },
      repository: {
        type: 'string',
        description: 'Alias. Required for multiple repositories.',
      },
      dir: {
        type: 'string',
        description: 'One directory name under repos/. Defaults to the alias.',
      },
      from: { ...ref, description: 'Optional for clone, required for fetch.' },
      to: { ...ref, description: 'Required for switch and push.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  validate(args) {
    if (!object(args)) return { issues: [{ message: 'expected an object' }] };
    const { action, repository, dir } = args;
    if (typeof action !== 'string' || !actions.includes(action))
      return { issues: [{ path: ['action'], message: 'expected clone, fetch, switch or push' }] };
    const field = fromActions.includes(action) ? 'from' : 'to';
    const issues = extra(args, ['action', 'repository', 'dir', field]);
    if (repository !== undefined && typeof repository !== 'string')
      issues.push({ path: ['repository'], message: 'expected a repository alias' });
    if (dir !== undefined && dir !== '' && !segment(dir))
      issues.push({ path: ['dir'], message: 'expected a single directory name' });
    const target = args[field];
    if (target !== undefined || action !== 'clone') {
      if (!object(target)) issues.push({ path: [field], message: 'expected { branch: string }' });
      else {
        issues.push(...extra(target, ['branch'], [field]));
        if (!branch(target.branch))
          issues.push({ path: [field, 'branch'], message: 'expected a literal Git branch name' });
      }
    }
    return issues.length ? { issues } : { value: args as GitInput };
  },
});

const shell = {
  command: { type: 'string', pattern: '\\S', description: 'Shell script for /bin/sh -c.' },
  cwd: { type: 'string', description: 'Directory relative to repos/.' },
  timeoutMs: {
    type: 'integer',
    minimum: 1,
    maximum: 2_147_483_647, // Node timers use a signed 32-bit delay.
    description: 'Time limit in milliseconds. Default: 120000.',
  },
};

export const execInput = toolInput<ExecInput>({
  jsonSchema: {
    type: 'object',
    properties: shell,
    required: ['command'],
    additionalProperties: false,
  },
  validate(args) {
    if (!object(args)) return { issues: [{ message: 'expected an object' }] };
    const issues = extra(args, Object.keys(shell));
    const { command, cwd, timeoutMs } = args;
    if (typeof command !== 'string' || !command.trim())
      issues.push({ path: ['command'], message: 'expected a non-empty shell command' });
    if (cwd !== undefined && typeof cwd !== 'string')
      issues.push({ path: ['cwd'], message: 'expected a directory relative to repos/' });
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < shell.timeoutMs.minimum ||
        timeoutMs > shell.timeoutMs.maximum)
    )
      issues.push({
        path: ['timeoutMs'],
        message: `expected an integer from ${shell.timeoutMs.minimum} to ${shell.timeoutMs.maximum}`,
      });
    return issues.length ? { issues } : { value: args as unknown as ExecInput };
  },
});
