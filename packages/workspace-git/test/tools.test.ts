import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type SecretResolver,
  silentLogger,
  type ToolDefinition,
  type ToolResult,
  withSandbox,
} from '@fyllo-agent/core';
import type { WorkspaceHandle } from '@fyllo-agent/core/spi';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { toolContext } from '@fyllo-agent/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type GitWorkspace, gitWorkspace } from '../src/git-workspace.js';
import { EXEC_TAIL_CHARS } from '../src/tools.js';
import { makeRemote, tempDir, ticket } from './helpers/repos.js';

const FILES = {
  'src/app.js': 'export const greet = () => "helo";\nexport const bye = () => "bye";\n',
  'src/util/math.js': 'export const add = (a, b) => a + b;\n',
  'README.md': '# app\nSay helo.\n',
  'node_modules/dep/index.js': 'module.exports = "helo";\n',
};

let dir: string;
let ws: GitWorkspace;
let handle: WorkspaceHandle;
let repo: string;
const t = ticket('tools');

beforeAll(async () => {
  dir = tempDir('tools');
  ws = gitWorkspace({
    root: join(dir, 'root'),
    repository: makeRemote(dir, FILES),
  });
  handle = await withSandbox(localSandbox({ root: dir }), ws, { kind: 'git' }).prepare(
    t,
    new AbortController().signal,
  );
  repo = join(dir, t.shortName, 'work', 'remote');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const secrets: SecretResolver = {
  get: async (name) => {
    throw new Error(`no secret ${name}`);
  },
};

/** Validates like the framework, then invokes. */
async function call(
  name: string,
  args: Record<string, unknown>,
  signal = new AbortController().signal,
): Promise<ToolResult & { issues?: string[] }> {
  const tool = ws.tools.find((x) => x.name === name) as ToolDefinition;
  const v = await tool.input['~standard'].validate(args);
  if (v.issues) {
    return {
      text: 'invalid',
      isError: true,
      issues: v.issues.map((i) => `${(i.path ?? []).join('.')}: ${i.message}`),
    };
  }
  const ctx = toolContext({
    ticket: t,
    workspace: handle,
    signal,
    log: silentLogger,
    secrets,
  });
  return tool.invoke(v.value, ctx);
}

test('the tools, their names and risk levels', () => {
  expect(ws.tools.map((x) => [x.name, x.risk])).toEqual([
    ['workspace_read_file', 'read'],
    ['workspace_search', 'read'],
    ['workspace_write_file', 'draft'],
    ['workspace_edit_file', 'draft'],
    ['workspace_exec', 'draft'],
    ['workspace_acquire', 'read'],
    ['workspace_repositories', 'read'],
  ]);
});

describe('workspace_read_file', () => {
  test('reads a file', async () => {
    expect((await call('workspace_read_file', { path: 'src/util/math.js' })).text).toBe(
      FILES['src/util/math.js'],
    );
  });
});

describe('workspace_search', () => {
  test('finds lines as path:line:text, skipping node_modules', async () => {
    const r = await call('workspace_search', { pattern: 'hel+o' });
    expect(r.text.split('\n').sort()).toEqual([
      'README.md:2:Say helo.',
      'src/app.js:1:export const greet = () => "helo";',
    ]);
  });

  test('under a directory, by file name, regardless of case', async () => {
    expect(
      (
        await call('workspace_search', {
          pattern: 'ADD',
          dir: 'src',
          glob: '*.js',
          ignoreCase: true,
        })
      ).text,
    ).toBe('src/util/math.js:1:export const add = (a, b) => a + b;');
    expect((await call('workspace_search', { pattern: 'helo', glob: '*.md' })).text).toBe(
      'README.md:2:Say helo.',
    );
  });

  test('no matches; a bad pattern is a tool error', async () => {
    expect((await call('workspace_search', { pattern: 'nothing-like-this' })).text).toBe(
      'No matches.',
    );
    const bad = await call('workspace_search', { pattern: 'a(' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/^Search failed/);
  });
});

describe('workspace_write_file and workspace_edit_file', () => {
  test('write creates directories', async () => {
    expect(
      (await call('workspace_write_file', { path: 'test/new/a.test.js', content: 'ok' })).text,
    ).toBe('Wrote test/new/a.test.js (2 chars).');
    expect(readFileSync(join(repo, 'test/new/a.test.js'), 'utf8')).toBe('ok');
  });

  test('edit replaces text that occurs once, literally', async () => {
    writeFileSync(join(repo, 'e.txt'), 'one two one\nthree\n');
    expect(
      (await call('workspace_edit_file', { path: 'e.txt', oldText: 'three', newText: '$& $1' }))
        .text,
    ).toBe('Edited e.txt: replaced 1 occurrence.');
    expect(readFileSync(join(repo, 'e.txt'), 'utf8')).toBe('one two one\n$& $1\n');
  });

  test('edit refuses text that is missing or occurs more than once, unless all', async () => {
    writeFileSync(join(repo, 'e.txt'), 'one two one\n');
    expect(
      (await call('workspace_edit_file', { path: 'e.txt', oldText: 'four', newText: 'x' })).text,
    ).toMatch(/^oldText was not found in e.txt/);
    expect(
      (await call('workspace_edit_file', { path: 'e.txt', oldText: 'one', newText: '1' })).text,
    ).toMatch(/^oldText occurs 2 times in e.txt/);
    expect(
      (
        await call('workspace_edit_file', {
          path: 'e.txt',
          oldText: 'one',
          newText: '1',
          all: true,
        })
      ).text,
    ).toBe('Edited e.txt: replaced 2 occurrences.');
    expect(readFileSync(join(repo, 'e.txt'), 'utf8')).toBe('1 two 1\n');
  });
});

describe('workspace_exec', () => {
  test('runs in the checkout; exit code, duration and output', async () => {
    const r = await call('workspace_exec', { command: 'pwd; echo out; echo err >&2; exit 3' });
    expect(r.text).toMatch(/^Exit code 3 after \d+\.\d s\.\n\n/);
    expect(r.text).toContain(`${repo}\nout\nerr\n`);
    expect(r.isError).toBeUndefined();
    expect(r.data).toMatchObject({ exitCode: 3, signal: null, stopped: null });
    expect((await call('workspace_exec', { command: 'true' })).text).toMatch(
      /^Exit code 0 after .* No output\.$/,
    );
  });

  test('git works in the checkout, with the workspace identity', async () => {
    await call('workspace_write_file', { path: 'src/app.js', content: 'fixed\n' });
    const r = await call('workspace_exec', {
      command: 'git commit -qam "Fix greet" && git log -1 --format="%an <%ae> %s"',
    });
    expect(r.text).toContain('Fyllo <fyllo@localhost> Fix greet');
  });

  test("a clean environment: not the engine's, a home of its own", async () => {
    process.env.FYLLO_TEST_ENGINE_SECRET = 'engine-secret-value-123';
    try {
      const r = await call('workspace_exec', { command: 'env' });
      expect(r.text).not.toContain('engine-secret-value-123');
      expect(r.text).toContain(`HOME=${join(dirname(dirname(repo)), 'home')}\n`);
      expect(r.text).toContain('GIT_TERMINAL_PROMPT=0');
    } finally {
      delete process.env.FYLLO_TEST_ENGINE_SECRET;
    }
  });

  test('the time limit stops the command and its children', async () => {
    const started = Date.now();
    const r = await call('workspace_exec', {
      command: 'echo started; sleep 30',
      timeoutSeconds: 1,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Stopped at the time limit of 1 s\.\n\nstarted\n/);
  });

  test('an interrupted turn stops the command', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await call('workspace_exec', { command: 'sleep 30' }, ac.signal);
    expect(r.text).toMatch(/^Stopped: the turn was interrupted\./);
    expect(r.isError).toBe(true);
  });

  test('background processes stop when the command ends', async () => {
    const r = await call('workspace_exec', { command: 'sleep 30 > /dev/null 2>&1 & echo $!' });
    const pid = Number(r.text.trim().split('\n').at(-1));
    expect(pid).toBeGreaterThan(0);
    // SIGKILL is delivered, and the orphan reaped, a moment later.
    const deadline = Date.now() + 2000;
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(alive(pid)).toBe(false);
  });

  test('long output: the end first, then all of it', async () => {
    const r = await call('workspace_exec', { command: 'seq 1 5000' });
    const lines = r.text.split('\n');
    expect(lines[0]).toMatch(
      /^Exit code 0 after .* Output: 23893 characters; the last 3000 first, then all of it\.$/,
    );
    const tail = r.text.indexOf(`--- the last ${EXEC_TAIL_CHARS} characters ---\n`);
    expect(tail).toBeGreaterThan(0);
    expect(tail).toBeLessThan(200);
    // The end is inside the first 4,000 characters, which the model gets inline.
    expect(r.text.slice(0, 4000)).toContain('4999\n5000\n');
    expect(r.text).toContain('--- the whole output ---\n1\n2\n3\n');
  });
});

/** Running, not ended and not a zombie waiting to be reaped. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}
