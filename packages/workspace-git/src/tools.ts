import { posix } from 'node:path';
import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import type { Sandbox, WorkspaceHandle } from '@fyllo-agent/core/spi';
import { objectInput } from './input.js';

type Prepared = WorkspaceHandle & { sandbox: Sandbox };
const handle = (ctx: ToolContext) => ctx.workspace as Prepared;
const SEARCH_TIMEOUT_MS = 30_000;
export const EXEC_DEFAULT_TIMEOUT_S = 120;
export const EXEC_MAX_TIMEOUT_S = 600;
/** The end of a command's output the model gets first, inside the framework's inline limit. */
export const EXEC_TAIL_CHARS = 3000;

/** The `path` field of the file tools. */
const PATH_FIELD = {
  type: 'string',
  description: 'Relative to the Workspace working directory, e.g. src/app.ts.',
  required: true,
} as const;

/** The tools `gitWorkspace` brings; each acts on the calling ticket's checkout. */
export function workspaceTools(git: {
  acquire(
    ticket: ToolContext['ticket'],
    ctx: { sandbox: Sandbox; signal: AbortSignal },
    repository?: string,
  ): Promise<string>;
  list(
    ticket: ToolContext['ticket'],
    ctx: { sandbox: Sandbox; signal: AbortSignal },
  ): Promise<string>;
}): ToolDefinition[] {
  const fileIn = (ctx: ToolContext, path: string) => posix.join(handle(ctx).cwd ?? '.', path);
  const read = async (ctx: ToolContext, path: string) =>
    Buffer.from(
      await handle(ctx).sandbox.readFile(fileIn(ctx, path), { signal: ctx.signal }),
    ).toString();
  const write = (ctx: ToolContext, path: string, text: string) =>
    handle(ctx).sandbox.writeFile(fileIn(ctx, path), Buffer.from(text), { signal: ctx.signal });
  const readFileTool: ToolDefinition<{ path: string }> = {
    name: 'workspace_read_file',
    description: 'Read a text file of the Workspace.',
    input: objectInput({
      path: PATH_FIELD,
    }),
    risk: 'read',
    async invoke({ path }, ctx) {
      const text = await read(ctx, path);
      return { text: text === '' ? '(empty file)' : text };
    },
  };

  const search: ToolDefinition<{
    pattern: string;
    dir?: string;
    glob?: string;
    ignoreCase?: boolean;
  }> = {
    name: 'workspace_search',
    description:
      "Search the Workspace's text files for a pattern (an extended regular expression, as grep -E takes it). Returns path:line:text. Skips .git, .fyllo and node_modules.",
    input: objectInput({
      pattern: {
        type: 'string',
        description: 'An extended regular expression, e.g. handleLogin|login_handler.',
        required: true,
      },
      dir: {
        type: 'string',
        description:
          'Search only under this directory, relative to the Workspace working directory.',
      },
      glob: { type: 'string', description: 'Search only files whose name matches, e.g. *.ts.' },
      ignoreCase: { type: 'boolean', description: 'Match regardless of case.' },
    }),
    risk: 'read',
    async invoke({ pattern, dir, glob, ignoreCase }, ctx) {
      const args = [
        '-rnIE',
        '--color=never',
        '--exclude-dir=.git',
        '--exclude-dir=node_modules',
        '--exclude-dir=.fyllo',
      ];
      if (ignoreCase) args.push('-i');
      if (glob) args.push(`--include=${glob}`);
      args.push('-e', pattern, '--', dir ?? '.');
      const { sandbox, cwd, env } = handle(ctx);
      const r = await sandbox.exec(['grep', ...args], {
        cwd,
        env,
        timeoutMs: SEARCH_TIMEOUT_MS,
        signal: ctx.signal,
      });
      if (r.exitCode === 1) return { text: 'No matches.' };
      if (r.exitCode !== 0) return fail(`Search failed: ${r.output.trim()}`);
      return { text: r.output.replaceAll(/^\.\//gm, '').trimEnd() };
    },
  };

  const writeFileTool: ToolDefinition<{ path: string; content: string }> = {
    name: 'workspace_write_file',
    description:
      'Create a file of the Workspace, or replace all of it. Creates missing directories. To change part of a file, use workspace_edit_file.',
    input: objectInput({
      path: PATH_FIELD,
      content: { type: 'string', description: 'The whole new content.', required: true },
    }),
    risk: 'draft',
    async invoke({ path, content }, ctx) {
      await write(ctx, path, content);
      return { text: `Wrote ${path} (${content.length} chars).` };
    },
  };

  const editFile: ToolDefinition<{
    path: string;
    oldText: string;
    newText: string;
    all?: boolean;
  }> = {
    name: 'workspace_edit_file',
    description:
      'Replace a text in a file of the Workspace. oldText must occur exactly once (include enough surrounding lines to make it unique), or set all to replace every occurrence. Copy oldText exactly from the file, with its whitespace.',
    input: objectInput({
      path: PATH_FIELD,
      oldText: { type: 'string', description: 'The exact text to replace.', required: true },
      newText: {
        type: 'string',
        description: 'What to put in its place; empty deletes it.',
        required: true,
      },
      all: { type: 'boolean', description: 'Replace every occurrence, not just one.' },
    }),
    risk: 'draft',
    async invoke({ path, oldText, newText, all }, ctx) {
      const parts = (await read(ctx, path)).split(oldText);
      const count = parts.length - 1;
      if (count === 0) {
        return fail(
          `oldText was not found in ${path}. Read the file and copy the text exactly, with its whitespace.`,
        );
      }
      if (count > 1 && !all) {
        return fail(
          `oldText occurs ${count} times in ${path}. Include more surrounding text to make it unique, or set all.`,
        );
      }
      await write(ctx, path, parts.join(newText));
      return { text: `Edited ${path}: replaced ${count} occurrence${count === 1 ? '' : 's'}.` };
    },
  };

  const exec: ToolDefinition<{ command: string; cwd?: string; timeoutSeconds?: number }> = {
    name: 'workspace_exec',
    description:
      `Run a shell command (sh -c) in the Workspace: build, test, run scripts, git (commit, diff, log). ` +
      `Time limit ${EXEC_DEFAULT_TIMEOUT_S} s unless you set timeoutSeconds (at most ${EXEC_MAX_TIMEOUT_S}). ` +
      `The result starts with the exit code and the end of the output. The workspace has no credentials: a host tool pushes the branch.`,
    input: objectInput({
      command: {
        type: 'string',
        description: 'The command line, e.g. npm test -- login.',
        required: true,
      },
      cwd: {
        type: 'string',
        description: 'Working directory relative to the Workspace working directory.',
      },
      timeoutSeconds: { type: 'integer', description: 'The time limit in seconds.' },
    }),
    risk: 'draft',
    async invoke({ command, timeoutSeconds, cwd }, ctx) {
      const workspace = handle(ctx);
      const limit = Math.min(timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_S, EXEC_MAX_TIMEOUT_S);
      const r = await workspace.sandbox.exec(['/bin/sh', '-c', command], {
        cwd: cwd === undefined ? workspace.cwd : fileIn(ctx, cwd),
        env: workspace.env,
        timeoutMs: limit * 1000,
        signal: ctx.signal,
      });
      const status =
        r.stopped === 'timeout'
          ? `Stopped at the time limit of ${limit} s.`
          : r.stopped === 'aborted'
            ? 'Stopped: the turn was interrupted.'
            : r.exitCode === null
              ? `Ended by signal ${r.signal} after ${seconds(r.durationMs)}.`
              : `Exit code ${r.exitCode} after ${seconds(r.durationMs)}.`;
      const data = {
        exitCode: r.exitCode,
        signal: r.signal,
        durationMs: r.durationMs,
        stopped: r.stopped ?? null,
        outputChars: r.totalChars,
      };
      let text: string;
      if (r.totalChars === 0) text = `${status} No output.`;
      else if (r.totalChars <= EXEC_TAIL_CHARS) text = `${status}\n\n${r.output}`;
      else {
        text =
          `${status} Output: ${r.totalChars} characters; the last ${EXEC_TAIL_CHARS} first, then all of it.\n\n` +
          `--- the last ${EXEC_TAIL_CHARS} characters ---\n${r.output.slice(-EXEC_TAIL_CHARS)}\n\n` +
          `--- the whole output ---\n${r.output}`;
      }
      return { text, data, ...(r.stopped ? { isError: true } : {}) };
    },
  };

  async function repositoryResult(result: Promise<string>): Promise<ToolResult> {
    try {
      return { text: await result };
    } catch (error) {
      return fail((error as Error).message);
    }
  }

  const acquire: ToolDefinition<{ repository?: string }> = {
    name: 'workspace_acquire',
    risk: 'read',
    description: 'Check out an allowed repository on the Ticket branch.',
    input: objectInput({
      repository: {
        type: 'string',
        description:
          'Repository name from workspace_repositories. Required when more than one is allowed.',
      },
    }),
    async invoke({ repository }, ctx) {
      return repositoryResult(
        git.acquire(ctx.ticket, { sandbox: handle(ctx).sandbox, signal: ctx.signal }, repository),
      );
    },
  };
  const list: ToolDefinition = {
    name: 'workspace_repositories',
    risk: 'read',
    description: 'List allowed repositories, current checkouts and recorded losses.',
    input: objectInput({}),
    async invoke(_, ctx) {
      return repositoryResult(
        git.list(ctx.ticket, { sandbox: handle(ctx).sandbox, signal: ctx.signal }),
      );
    },
  };
  return [readFileTool, search, writeFileTool, editFile, exec, acquire, list].map(
    (tool: ToolDefinition) => ({
      ...tool,
      async invoke(args, ctx) {
        if (!ctx.workspace?.sandbox) return fail('no git workspace is prepared for this ticket');
        return tool.invoke(args, ctx);
      },
    }),
  );
}

function fail(text: string): ToolResult {
  return { text, isError: true };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}
