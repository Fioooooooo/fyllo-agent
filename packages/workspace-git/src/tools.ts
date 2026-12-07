import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, readlink, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ToolContext, ToolDefinition, ToolResult } from '@fyllo-agent/core';
import { blockedBy } from './blocked.js';
import { execOnHost } from './exec.js';
import { objectInput } from './input.js';
import { locate, PathRefused } from './paths.js';

/** A ticket's checkout and the home directory its commands get. */
export interface Checkout {
  repo: string;
  home: string;
}

export interface ToolsEnv {
  /** The checkout of the calling ticket, from `ctx.workspace`; throws when there is none. */
  checkout(ctx: ToolContext): Checkout;
  /** The environment of a command in `checkout`. */
  commandEnv(checkout: Checkout): Record<string, string>;
  blockedCommands: readonly string[];
}

/** Directories `workspace_list_files` names but doesn't list, and search skips. */
const NOT_LISTED = new Set(['.git', 'node_modules']);
const LIST_MAX = 1000;
const READ_MAX_BYTES = 1_000_000;
const SEARCH_MAX_LINES = 200;
const SEARCH_LINE_MAX = 300;
const SEARCH_TIMEOUT_MS = 30_000;
export const EXEC_DEFAULT_TIMEOUT_S = 120;
export const EXEC_MAX_TIMEOUT_S = 600;
/** The end of a command's output the model gets first, inside the framework's inline limit. */
export const EXEC_TAIL_CHARS = 3000;
/** A command's output kept in the result; beyond it, the middle is cut. */
export const EXEC_OUTPUT_MAX = 200_000;

/** The tools `gitWorkspace` brings; each acts on the calling ticket's checkout. */
export function workspaceTools(env: ToolsEnv): ToolDefinition[] {
  const listFiles: ToolDefinition<{ dir?: string }> = {
    name: 'workspace_list_files',
    description: `List the files in the checkout, or under a directory of it, recursively. .git and node_modules are named but not listed; at most ${LIST_MAX} entries.`,
    input: objectInput({
      dir: {
        type: 'string',
        description: 'A directory relative to the checkout, e.g. src. Default: all of it.',
        path: true,
      },
    }),
    risk: 'read',
    invoke: guarded(async ({ dir }, ctx) => {
      const { repo } = env.checkout(ctx);
      const at = await locate(repo, dir ?? '.');
      if (!(await stat(at.abs)).isDirectory())
        return fail(`'${at.rel}' is a file, not a directory.`);
      const out: string[] = [];
      const complete = await walk(at.abs, at.rel === '.' ? '' : at.rel, out);
      if (out.length === 0) return { text: '(no files)' };
      if (!complete) out.push(`… more files; list a directory to see them.`);
      return { text: out.join('\n') };
    }),
  };

  const readFileTool: ToolDefinition<{ path: string }> = {
    name: 'workspace_read_file',
    description: 'Read a text file of the checkout.',
    input: objectInput({
      path: {
        type: 'string',
        description: 'Relative to the checkout, e.g. src/app.ts.',
        required: true,
        path: true,
      },
    }),
    risk: 'read',
    invoke: guarded(async ({ path }, ctx) => {
      const at = await locate(env.checkout(ctx).repo, path);
      const info = await stat(at.abs);
      if (info.isDirectory()) return fail(`'${at.rel}' is a directory; use workspace_list_files.`);
      if (info.size > READ_MAX_BYTES) {
        return fail(
          `'${at.rel}' has ${info.size} bytes, more than ${READ_MAX_BYTES}; use workspace_search, or a command such as sed -n.`,
        );
      }
      const bytes = await readFile(at.abs);
      if (bytes.subarray(0, 8000).includes(0))
        return fail(`'${at.rel}' is a binary file (${info.size} bytes).`);
      const text = bytes.toString('utf8');
      return { text: text === '' ? '(empty file)' : text };
    }),
  };

  const search: ToolDefinition<{
    pattern: string;
    dir?: string;
    glob?: string;
    ignoreCase?: boolean;
  }> = {
    name: 'workspace_search',
    description: `Search the checkout's text files for a pattern (an extended regular expression, as grep -E takes it). Returns path:line:text, at most ${SEARCH_MAX_LINES} lines. Skips .git and node_modules.`,
    input: objectInput({
      pattern: {
        type: 'string',
        description: 'An extended regular expression, e.g. handleLogin|login_handler.',
        required: true,
        nonEmpty: true,
      },
      dir: {
        type: 'string',
        description: 'Search only under this directory, relative to the checkout.',
        path: true,
      },
      glob: { type: 'string', description: 'Search only files whose name matches, e.g. *.ts.' },
      ignoreCase: { type: 'boolean', description: 'Match regardless of case.' },
    }),
    risk: 'read',
    invoke: guarded(async ({ pattern, dir, glob, ignoreCase }, ctx) => {
      const { repo } = env.checkout(ctx);
      const at = await locate(repo, dir ?? '.');
      const args = ['-rnIE', '--color=never'];
      for (const d of NOT_LISTED) args.push(`--exclude-dir=${d}`);
      if (ignoreCase) args.push('-i');
      if (glob) args.push(`--include=${glob}`);
      args.push('-e', pattern, '--', at.rel);
      const r = await grep(args, await locateRoot(repo), ctx.signal);
      if (r.code === 1) return { text: 'No matches.' };
      if (r.code !== 0 && r.stdout === '')
        return fail(`Search failed: ${r.stderr.trim() || `grep exited with ${r.code}`}`);
      const lines = r.stdout.split('\n').filter((l) => l !== '');
      const shown = lines.slice(0, SEARCH_MAX_LINES).map((l) => {
        const line = l.startsWith('./') ? l.slice(2) : l;
        return line.length > SEARCH_LINE_MAX ? `${line.slice(0, SEARCH_LINE_MAX)} …` : line;
      });
      if (lines.length > SEARCH_MAX_LINES || r.truncated) {
        shown.push(`… more matches; narrow the pattern, dir or glob.`);
      }
      return { text: shown.join('\n') };
    }),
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
        path: true,
      },
      content: { type: 'string', description: 'The whole new content.', required: true },
    }),
    risk: 'draft',
    invoke: guarded(async ({ path, content }, ctx) => {
      const at = await locate(env.checkout(ctx).repo, path, true);
      if (at.rel === '.') return fail('Name a file, not the checkout.');
      if (await isDirectory(at.abs)) return fail(`'${at.rel}' is a directory.`);
      await mkdir(dirname(at.abs), { recursive: true });
      await writeFile(at.abs, content);
      return { text: `Wrote ${at.rel} (${content.length} chars).` };
    }),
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
        path: true,
      },
      oldText: {
        type: 'string',
        description: 'The exact text to replace.',
        required: true,
        nonEmpty: true,
      },
      newText: {
        type: 'string',
        description: 'What to put in its place; empty deletes it.',
        required: true,
      },
      all: { type: 'boolean', description: 'Replace every occurrence, not just one.' },
    }),
    risk: 'draft',
    invoke: guarded(async ({ path, oldText, newText, all }, ctx) => {
      const at = await locate(env.checkout(ctx).repo, path, true);
      let text: string;
      try {
        text = await readFile(at.abs, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fail(`No file '${at.rel}'.`);
        throw e;
      }
      const parts = text.split(oldText);
      const count = parts.length - 1;
      if (count === 0) {
        return fail(
          `oldText was not found in ${at.rel}. Read the file and copy the text exactly, with its whitespace.`,
        );
      }
      if (count > 1 && !all) {
        return fail(
          `oldText occurs ${count} times in ${at.rel}. Include more surrounding text to make it unique, or set all.`,
        );
      }
      await writeFile(at.abs, parts.join(newText));
      return { text: `Edited ${at.rel}: replaced ${count} occurrence${count === 1 ? '' : 's'}.` };
    }),
  };

  const exec: ToolDefinition<{ command: string; timeoutSeconds?: number }> = {
    name: 'workspace_exec',
    description:
      `Run a shell command (sh -c) in the checkout: build, test, run scripts, git (commit, diff, log). ` +
      `Time limit ${EXEC_DEFAULT_TIMEOUT_S} s unless you set timeoutSeconds (at most ${EXEC_MAX_TIMEOUT_S}). ` +
      `The result starts with the exit code and the end of the output. The workspace has no credentials; pushing and remote commands are refused.`,
    input: objectInput({
      command: {
        type: 'string',
        description: 'The command line, e.g. npm test -- login.',
        required: true,
        nonEmpty: true,
      },
      timeoutSeconds: {
        type: 'integer',
        description: 'The time limit in seconds.',
        minimum: 1,
        maximum: EXEC_MAX_TIMEOUT_S,
      },
    }),
    risk: 'draft',
    invoke: guarded(async ({ command, timeoutSeconds }, ctx) => {
      const blocked = blockedBy(command, env.blockedCommands);
      if (blocked) {
        return fail(
          `Refused: '${blocked}' is blocked in this workspace. It has no credentials for it; pushing is done by a host tool, not from a command.`,
        );
      }
      const checkout = env.checkout(ctx);
      const limit = timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_S;
      const r = await execOnHost(command, {
        cwd: checkout.repo,
        env: env.commandEnv(checkout),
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
    }),
  };

  return [listFiles, readFileTool, search, writeFileTool, editFile, exec];
}

/** A refused path is a tool error the model can act on, not a failure. */
function guarded<A>(
  invoke: (args: A, ctx: ToolContext) => Promise<ToolResult>,
): (args: A, ctx: ToolContext) => Promise<ToolResult> {
  return async (args, ctx) => {
    try {
      return await invoke(args, ctx);
    } catch (e) {
      if (e instanceof PathRefused) return fail(e.message);
      throw e;
    }
  };
}

function fail(text: string): ToolResult {
  return { text, isError: true };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function locateRoot(repo: string): Promise<string> {
  return (await locate(repo, '.')).abs;
}

/** Lists `abs` into `out`; `false` when it stopped at the limit. Doesn't follow symlinks. */
async function walk(abs: string, rel: string, out: string[]): Promise<boolean> {
  const entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const e of entries) {
    if (out.length >= LIST_MAX) return false;
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out.push(`${path} -> ${await readlink(join(abs, e.name))}`);
    else if (e.isDirectory()) {
      if (NOT_LISTED.has(e.name)) out.push(`${path}/ (not listed)`);
      else if (!(await walk(join(abs, e.name), path, out))) return false;
    } else out.push(path);
  }
  return true;
}

interface GrepResult {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** grep on the host, in the checkout. GNU grep's -E matcher has no catastrophic backtracking. */
function grep(args: string[], cwd: string, signal: AbortSignal): Promise<GrepResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'grep',
      args,
      {
        cwd,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C.UTF-8' },
        signal,
        timeout: SEARCH_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr, truncated: false });
        const e = error as NodeJS.ErrnoException & { code?: unknown };
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return resolve({ code: 0, stdout, stderr, truncated: true });
        }
        if (typeof e.code === 'number')
          return resolve({ code: e.code, stdout, stderr, truncated: false });
        if (error.killed)
          return resolve({
            code: 2,
            stdout,
            stderr: 'the search took too long; narrow it',
            truncated: false,
          });
        reject(error);
      },
    );
  });
}
