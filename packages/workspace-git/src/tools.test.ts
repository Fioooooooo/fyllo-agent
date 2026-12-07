import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type SecretResolver,
  silentLogger,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  type WorkspaceHandle,
} from '@fyllo-agent/core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeRemote, tempDir, ticket } from './__tests__/repos.js';
import { type GitWorkspace, gitWorkspace } from './git-workspace.js';
import { EXEC_TAIL_CHARS } from './tools.js';

const FILES = {
  'src/app.js': 'export const greet = () => "helo";\nexport const bye = () => "bye";\n',
  'src/util/math.js': 'export const add = (a, b) => a + b;\n',
  'README.md': '# app\nSay helo.\n',
  'node_modules/dep/index.js': 'module.exports = "helo";\n',
};

let dir: string;
let outside: string;
let ws: GitWorkspace;
let handle: WorkspaceHandle;
let repo: string;
const t = ticket('tools');

beforeAll(async () => {
  dir = tempDir('tools');
  outside = join(dir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'host file');
  ws = gitWorkspace({
    root: join(dir, 'root'),
    repository: makeRemote(dir, FILES),
    isolation: 'none',
    env: { APP_MODE: 'test' },
    committer: { name: 'Fyllo Bot', email: 'bot@example.com' },
  });
  handle = await ws.prepare(t, new AbortController().signal);
  repo = handle.cwd as string;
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
  const ctx: ToolContext = {
    ticket: t,
    workspace: handle,
    signal,
    log: silentLogger,
    secrets,
    sources: {
      read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
    },
  };
  return tool.invoke(v.value, ctx);
}

test('the tools, their names and risk levels', () => {
  expect(ws.tools.map((x) => [x.name, x.risk])).toEqual([
    ['workspace_list_files', 'read'],
    ['workspace_read_file', 'read'],
    ['workspace_search', 'read'],
    ['workspace_write_file', 'draft'],
    ['workspace_edit_file', 'draft'],
    ['workspace_exec', 'draft'],
  ]);
});

describe('workspace_list_files', () => {
  test('lists recursively; names .git and node_modules without listing them', async () => {
    const r = await call('workspace_list_files', {});
    expect(r.text.split('\n')).toEqual([
      '.git/ (not listed)',
      'README.md',
      'node_modules/ (not listed)',
      'src/app.js',
      'src/util/math.js',
    ]);
  });

  test('under a directory', async () => {
    expect((await call('workspace_list_files', { dir: 'src/util' })).text).toBe('src/util/math.js');
    expect((await call('workspace_list_files', { dir: 'nope' })).isError).toBe(true);
  });
});

describe('workspace_read_file', () => {
  test('reads a file; a missing file, a directory and a binary are tool errors', async () => {
    expect((await call('workspace_read_file', { path: './src//util/math.js' })).text).toBe(
      FILES['src/util/math.js'],
    );
    expect(await call('workspace_read_file', { path: 'missing.js' })).toEqual({
      text: "No file or directory 'missing.js'.",
      isError: true,
    });
    expect((await call('workspace_read_file', { path: 'src' })).text).toMatch(/is a directory/);
    writeFileSync(join(repo, 'image.bin'), Buffer.from([1, 2, 0, 3]));
    expect((await call('workspace_read_file', { path: 'image.bin' })).text).toMatch(/binary file/);
    rmSync(join(repo, 'image.bin'));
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
    expect(
      (await call('workspace_edit_file', { path: 'missing.txt', oldText: 'a', newText: 'b' })).text,
    ).toBe("No file 'missing.txt'.");
  });
});

describe('paths stay inside the checkout', () => {
  test('by their text: absolute paths and .. are invalid arguments', async () => {
    for (const path of ['/etc/passwd', '../outside/secret.txt', 'src/../../x', 'a\\b']) {
      const r = await call('workspace_read_file', { path });
      expect(r.issues, path).toEqual([
        'path: must be a relative path inside the workspace, e.g. src/app.ts',
      ]);
    }
  });

  test('by their real location: a symlink out of the checkout is refused', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(repo, 'link.txt'));
    symlinkSync(outside, join(repo, 'linkdir'));
    symlinkSync(join(outside, 'not-yet.txt'), join(repo, 'dangling.txt'));
    try {
      for (const [tool, args] of [
        ['workspace_read_file', { path: 'link.txt' }],
        ['workspace_read_file', { path: 'linkdir/secret.txt' }],
        ['workspace_list_files', { dir: 'linkdir' }],
        ['workspace_search', { pattern: 'host', dir: 'linkdir' }],
        ['workspace_write_file', { path: 'link.txt', content: 'x' }],
        ['workspace_write_file', { path: 'linkdir/new.txt', content: 'x' }],
        ['workspace_write_file', { path: 'dangling.txt', content: 'x' }],
        ['workspace_edit_file', { path: 'link.txt', oldText: 'host', newText: 'x' }],
      ] as const) {
        const r = await call(tool, args);
        expect(r.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(r.text, tool).toMatch(/outside the workspace|is a symlink/);
      }
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('host file');
      expect(() => readFileSync(join(outside, 'not-yet.txt'))).toThrow();
      // Search doesn't follow symlinks inside the checkout either.
      expect((await call('workspace_search', { pattern: 'host file' })).text).toBe('No matches.');
      // The listing shows a symlink, without following it.
      expect((await call('workspace_list_files', {})).text).toContain(
        `link.txt -> ${join(outside, 'secret.txt')}`,
      );
    } finally {
      for (const l of ['link.txt', 'linkdir', 'dangling.txt']) rmSync(join(repo, l));
    }
  });

  test('a symlink that stays inside is followed', async () => {
    symlinkSync('src/util', join(repo, 'u'));
    try {
      expect((await call('workspace_read_file', { path: 'u/math.js' })).text).toBe(
        FILES['src/util/math.js'],
      );
    } finally {
      rmSync(join(repo, 'u'));
    }
  });

  test('the file tools never write inside .git', async () => {
    const before = readFileSync(join(repo, '.git/config'), 'utf8');
    for (const [tool, args] of [
      ['workspace_write_file', { path: '.git/hooks/pre-push', content: 'evil' }],
      ['workspace_edit_file', { path: '.git/config', oldText: '[core]', newText: 'x' }],
    ] as const) {
      expect((await call(tool, args)).text).toMatch(/inside \.git/);
    }
    expect(readFileSync(join(repo, '.git/config'), 'utf8')).toBe(before);
    // Reading is fine.
    expect((await call('workspace_read_file', { path: '.git/HEAD' })).text).toContain(
      'refs/heads/fyllo/',
    );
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

  test('git works in the checkout, with the configured identity', async () => {
    await call('workspace_write_file', { path: 'src/app.js', content: 'fixed\n' });
    const r = await call('workspace_exec', {
      command: 'git commit -qam "Fix greet" && git log -1 --format="%an <%ae> %s"',
    });
    expect(r.text).toContain('Fyllo Bot <bot@example.com> Fix greet');
  });

  test("a clean environment: not the engine's, a home of its own, the provider's variables", async () => {
    process.env.FYLLO_TEST_ENGINE_SECRET = 'engine-secret-value-123';
    try {
      const r = await call('workspace_exec', { command: 'env' });
      expect(r.text).not.toContain('engine-secret-value-123');
      expect(r.text).toContain(`HOME=${join(dirname(repo), 'home')}\n`);
      expect(r.text).toContain('APP_MODE=test');
      expect(r.text).toContain('GIT_TERMINAL_PROMPT=0');
    } finally {
      delete process.env.FYLLO_TEST_ENGINE_SECRET;
    }
  });

  test('blocked commands are refused before they run', async () => {
    for (const command of [
      'git push origin HEAD',
      'echo hi && git -C . push',
      'FOO=1 ssh host',
      'sh -c "kubectl get pods"',
    ]) {
      const r = await call('workspace_exec', { command: `${command}; touch ran` });
      expect(r.isError, command).toBe(true);
      expect(r.text).toMatch(/^Refused: '[a-z ]+' is blocked in this workspace/);
    }
    expect((await call('workspace_read_file', { path: 'ran' })).isError).toBe(true);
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
