import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import type { ExecResult, ExecRun } from './exec.js';
import { objectInput } from './input.js';

/** A ticket's checkout and the home directory its commands get. */
export interface Checkout {
  repo: string;
  home: string;
  shortName: string;
}

export interface ToolsEnv {
  /** The checkout of the calling ticket, from `ctx.workspace`; throws when there is none. */
  checkout(ctx: ToolContext): Checkout;
  /** Runs `sh -c command` in the checkout. */
  run(checkout: Checkout, command: string, run: ExecRun): Promise<ExecResult>;
}

const SEARCH_TIMEOUT_MS = 30_000;
export const EXEC_DEFAULT_TIMEOUT_S = 120;
export const EXEC_MAX_TIMEOUT_S = 600;
/** The end of a command's output the model gets first, inside the framework's inline limit. */
export const EXEC_TAIL_CHARS = 3000;
/** A command's output kept in the result; beyond it, the middle is cut. */
export const EXEC_OUTPUT_MAX = 200_000;

/** The tools `gitWorkspace` brings; each acts on the calling ticket's checkout. */
export function workspaceTools(env: ToolsEnv): ToolDefinition[] {
  const fileIn = (ctx: ToolContext, path: string) => join(env.checkout(ctx).repo, path);

  const readFileTool: ToolDefinition<{ path: string }> = {
    name: 'workspace_read_file',
    description: 'Read a text file of the checkout.',
    input: objectInput({
      path: {
        type: 'string',
        description: 'Relative to the checkout, e.g. src/app.ts.',
        required: true,
      },
    }),
    risk: 'read',
    async invoke({ path }, ctx) {
      const text = await readFile(fileIn(ctx, path), 'utf8');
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
      "Search the checkout's text files for a pattern (an extended regular expression, as grep -E takes it). Returns path:line:text. Skips .git and node_modules.",
    input: objectInput({
      pattern: {
        type: 'string',
        description: 'An extended regular expression, e.g. handleLogin|login_handler.',
        required: true,
      },
      dir: {
        type: 'string',
        description: 'Search only under this directory, relative to the checkout.',
      },
      glob: { type: 'string', description: 'Search only files whose name matches, e.g. *.ts.' },
      ignoreCase: { type: 'boolean', description: 'Match regardless of case.' },
    }),
    risk: 'read',
    async invoke({ pattern, dir, glob, ignoreCase }, ctx) {
      const args = ['-rnIE', '--color=never', '--exclude-dir=.git', '--exclude-dir=node_modules'];
      if (ignoreCase) args.push('-i');
      if (glob) args.push(`--include=${glob}`);
      args.push('-e', pattern, '--', dir ?? '.');
      const r = await env.run(env.checkout(ctx), `grep ${args.map(quote).join(' ')} 2>&1`, {
        timeoutMs: SEARCH_TIMEOUT_MS,
        signal: ctx.signal,
        maxChars: EXEC_OUTPUT_MAX,
      });
      if (r.exitCode === 1) return { text: 'No matches.' };
      if (r.exitCode !== 0) return fail(`Search failed: ${r.output.trim()}`);
      return { text: r.output.replaceAll(/^\.\//gm, '').trimEnd() };
    },
  };

  const writeFileTool: ToolDefinition<{ path: string; content: string }> = {
    name: 'workspace_write_file',
    description:
      'Create a file of the checkout, or replace all of it. Creates missing directories. To change part of a file, use workspace_edit_file.',
    input: objectInput({
      path: {
        type: 'string',
        description: 'Relative to the checkout, e.g. src/app.ts.',
        required: true,
      },
      content: { type: 'string', description: 'The whole new content.', required: true },
    }),
    risk: 'draft',
    async invoke({ path, content }, ctx) {
      const file = fileIn(ctx, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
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
      'Replace a text in a file of the checkout. oldText must occur exactly once (include enough surrounding lines to make it unique), or set all to replace every occurrence. Copy oldText exactly from the file, with its whitespace.',
    input: objectInput({
      path: {
        type: 'string',
        description: 'Relative to the checkout, e.g. src/app.ts.',
        required: true,
      },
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
      const file = fileIn(ctx, path);
      const parts = (await readFile(file, 'utf8')).split(oldText);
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
      await writeFile(file, parts.join(newText));
      return { text: `Edited ${path}: replaced ${count} occurrence${count === 1 ? '' : 's'}.` };
    },
  };

  const exec: ToolDefinition<{ command: string; timeoutSeconds?: number }> = {
    name: 'workspace_exec',
    description:
      `Run a shell command (sh -c) in the checkout: build, test, run scripts, git (commit, diff, log). ` +
      `Time limit ${EXEC_DEFAULT_TIMEOUT_S} s unless you set timeoutSeconds (at most ${EXEC_MAX_TIMEOUT_S}). ` +
      `The result starts with the exit code and the end of the output. The workspace has no credentials: a host tool pushes the branch.`,
    input: objectInput({
      command: {
        type: 'string',
        description: 'The command line, e.g. npm test -- login.',
        required: true,
      },
      timeoutSeconds: { type: 'integer', description: 'The time limit in seconds.' },
    }),
    risk: 'draft',
    async invoke({ command, timeoutSeconds }, ctx) {
      const checkout = env.checkout(ctx);
      const limit = Math.min(timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_S, EXEC_MAX_TIMEOUT_S);
      const r = await env.run(checkout, command, {
        timeoutMs: limit * 1000,
        signal: ctx.signal,
        maxChars: EXEC_OUTPUT_MAX,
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

  return [readFileTool, search, writeFileTool, editFile, exec];
}

function fail(text: string): ToolResult {
  return { text, isError: true };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** A word for `sh`, quoted so nothing in it is special. */
export function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}
