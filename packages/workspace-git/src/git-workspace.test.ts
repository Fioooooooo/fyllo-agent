import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PermanentError } from '@fyllo-agent/core';
import { workspaceContract } from '@fyllo-agent/testing/contract';
import { afterEach, describe, expect, test } from 'vitest';
import { httpRemote, makeRemote, pushBranch, sh, tempDir, ticket } from './__tests__/repos.js';
import { type GitWorkspaceOptions, gitWorkspace } from './git-workspace.js';

const signal = () => new AbortController().signal;
const FILES = { 'src/app.js': 'export const greet = () => "helo";\n', 'README.md': '# app\n' };

workspaceContract('gitWorkspace', async () => {
  const dir = tempDir('contract');
  const remote = makeRemote(dir, FILES);
  return {
    provider: gitWorkspace({ root: join(dir, 'root'), repository: remote, isolation: 'none' }),
    cleanup: async () => rmSync(dir, { recursive: true, force: true }),
  };
});

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function setup(options: Partial<GitWorkspaceOptions> = {}, branch = 'trunk') {
  const dir = tempDir('ws');
  dirs.push(dir);
  const remote = makeRemote(dir, FILES, branch);
  const root = join(dir, 'root');
  const ws = gitWorkspace({ root, repository: remote, isolation: 'none', ...options });
  return { dir, remote, root, ws };
}

const git = (cwd: string, ...args: string[]) => sh('git', args, cwd).trim();

describe('prepare', () => {
  test("a clone on the ticket's branch, from the default branch, origin set to the repository", async () => {
    const { ws, remote, root } = setup({ env: { NODE_ENV: 'test' } });
    const t = ticket('a');
    const handle = await ws.prepare(t, signal());

    expect(handle.id).toBe(`git-${t.shortName}`);
    expect(handle.cwd).toBe(join(root, 'tickets', t.shortName, 'repo'));
    expect(handle.env).toEqual({ NODE_ENV: 'test' });
    const repo = handle.cwd as string;
    expect(readFileSync(join(repo, 'src/app.js'), 'utf8')).toBe(FILES['src/app.js']);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(`fyllo/${t.shortName}`);
    expect(git(repo, 'remote', 'get-url', 'origin')).toBe(remote);
    // A clone, not a worktree: its .git is a directory of its own.
    expect(statSync(join(repo, '.git')).isDirectory()).toBe(true);
    // The default branch was found ('trunk', not an assumed 'main').
    expect(git(repo, 'rev-parse', 'origin/trunk')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(handle.describe).toContain(`on the branch \`fyllo/${t.shortName}\``);
    expect(handle.describe).toContain('It started from `trunk` at');
    expect(ws.checkoutPath(t)).toBe(repo);
    expect(ws.branchName(t)).toBe(`fyllo/${t.shortName}`);
  });

  test('a mirror per repository, shared by tickets; each ticket its own clone', async () => {
    const { ws, root } = setup();
    const a = await ws.prepare(ticket('a'), signal());
    const b = await ws.prepare(ticket('b'), signal());
    expect(a.cwd).not.toBe(b.cwd);
    expect(readdirSync(join(root, 'mirrors'))).toHaveLength(1);
  });

  test('the base and the repository can be chosen per ticket', async () => {
    const { ws, remote } = setup({
      repository: (t) => ({
        url: remote,
        base: t.title.includes('release') ? 'release' : undefined,
      }),
    });
    pushBranch(remote, 'release', { 'src/app.js': 'release version\n' });
    const onRelease = await ws.prepare(ticket('r', 'Fix the release build'), signal());
    const onTrunk = await ws.prepare(ticket('t', 'Fix the trunk build'), signal());
    expect(readFileSync(join(onRelease.cwd as string, 'src/app.js'), 'utf8')).toBe(
      'release version\n',
    );
    expect(readFileSync(join(onTrunk.cwd as string, 'src/app.js'), 'utf8')).toBe(
      FILES['src/app.js'],
    );
    expect(onRelease.describe).toContain('It started from `release`');
  });

  test("continues the ticket's branch when the repository already has it", async () => {
    const { ws, remote } = setup();
    const t = ticket('a');
    pushBranch(remote, `fyllo/${t.shortName}`, { 'src/app.js': 'pushed before\n' });
    const handle = await ws.prepare(t, signal());
    expect(readFileSync(join(handle.cwd as string, 'src/app.js'), 'utf8')).toBe('pushed before\n');
    expect(handle.describe).toContain('It continues the branch as the repository had it');
  });

  test('again: the same checkout with its changes, without fetching', async () => {
    const { ws, remote } = setup();
    const t = ticket('a');
    const first = await ws.prepare(t, signal());
    writeFileSync(join(first.cwd as string, 'work.txt'), 'in progress');
    rmSync(remote, { recursive: true, force: true }); // a fetch would fail now
    const again = await ws.prepare(t, signal());
    expect(again).toEqual(first);
    expect(readFileSync(join(again.cwd as string, 'work.txt'), 'utf8')).toBe('in progress');
  });

  test('a half-made checkout from a crash is removed and made again', async () => {
    const { ws, root } = setup();
    const t = ticket('a');
    await ws.prepare(ticket('setup'), signal()); // creates the layout
    const leftover = join(root, 'tickets', `.tmp-${t.shortName}-dead`);
    mkdirSync(join(leftover, 'repo'), { recursive: true });
    const unfinished = join(root, 'tickets', t.shortName);
    mkdirSync(unfinished, { recursive: true });
    writeFileSync(join(unfinished, 'junk'), 'x');

    const handle = await ws.prepare(t, signal());
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(join(unfinished, 'junk'))).toBe(false);
    expect(existsSync(join(handle.cwd as string, 'src/app.js'))).toBe(true);
  });

  test('refuses a URL with a password, and a base the repository lacks, as permanent', async () => {
    const withPassword = setup({ repository: 'https://bot:s3cret-token@example.com/a/b.git' });
    await expect(withPassword.ws.prepare(ticket('a'), signal())).rejects.toBeInstanceOf(
      PermanentError,
    );

    const { dir, remote } = setup();
    const noBase = gitWorkspace({
      root: join(dir, 'root-nobase'),
      repository: { url: remote, base: 'nope' },
      isolation: 'none',
    });
    const failure = noBase.prepare(ticket('a'), signal());
    await expect(failure).rejects.toBeInstanceOf(PermanentError);
    await expect(failure).rejects.toThrow(/no branch, tag or commit 'nope'/);
  });

  test('the worker gets notes on how to work in the repository', async () => {
    const { ws } = setup({ notes: (t) => `Run \`npm test\` for ${t.shortName}.` });
    const t = ticket('a');
    const handle = await ws.prepare(t, signal());
    expect(handle.describe.endsWith(`\n\nRun \`npm test\` for ${t.shortName}.`)).toBe(true);
  });

  test('isolation is none or a container with an image', () => {
    for (const isolation of ['container', {}, { container: {} }, { container: { image: '' } }]) {
      expect(() =>
        gitWorkspace({ root: '/x', repository: '/y', isolation: isolation as 'none' }),
      ).toThrow(/isolation is 'none' or \{ container: \{ image \} \}/);
    }
  });
});

describe('release', () => {
  test('destroy removes the checkout and its home; the mirror stays', async () => {
    const { ws, root } = setup();
    const t = ticket('a');
    await ws.prepare(t, signal());
    await ws.release(t, 'destroy');
    expect(existsSync(join(root, 'tickets', t.shortName))).toBe(false);
    expect(readdirSync(join(root, 'mirrors'))).toHaveLength(1);
  });

  test('destroy also removes directories a command made read-only', async () => {
    const { ws, root } = setup();
    const t = ticket('a');
    const handle = await ws.prepare(t, signal());
    sh('sh', ['-c', 'mkdir -p locked/in && touch locked/in/f && chmod -R a-w locked'], handle.cwd);
    await ws.release(t, 'destroy');
    expect(existsSync(join(root, 'tickets', t.shortName))).toBe(false);
  });

  test('keep keeps the work, commits included, for a person to look at', async () => {
    const { ws } = setup();
    const t = ticket('a');
    const handle = await ws.prepare(t, signal());
    const repo = handle.cwd as string;
    writeFileSync(join(repo, 'src/app.js'), 'fixed\n');
    sh('git', ['commit', '--quiet', '-am', 'fix'], repo);
    await ws.release(t, 'keep');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('fix');
    expect((await ws.prepare(t, signal())).cwd).toBe(repo);
  });
});

describe('credentials', () => {
  const USER = 'x-access-token';
  const PASSWORD = 'ghs_testTokenValue1234567890abcdef';

  test('fetch over HTTP with credentials; they are stored nowhere', async () => {
    const dir = tempDir('http');
    dirs.push(dir);
    makeRemote(dir, FILES);
    const server = await httpRemote(dir, USER, PASSWORD);
    try {
      const asked: string[] = [];
      const root = join(dir, 'root');
      const ws = gitWorkspace({
        root,
        repository: server.url('remote.git'),
        isolation: 'none',
        credentials: (url) => {
          asked.push(url);
          return { username: USER, password: PASSWORD };
        },
      });
      const handle = await ws.prepare(ticket('a'), signal());
      expect(readFileSync(join(handle.cwd as string, 'src/app.js'), 'utf8')).toBe(
        FILES['src/app.js'],
      );
      expect(asked).toEqual([server.url('remote.git')]);
      expect(server.requests.some((r) => r.user === USER)).toBe(true);
      expect(git(handle.cwd as string, 'remote', 'get-url', 'origin')).toBe(
        server.url('remote.git'),
      );

      // Not in the mirror, the checkout, its home, or the askpass script.
      for (const file of filesUnder(root)) {
        expect(readFileSync(file).includes(PASSWORD), file).toBe(false);
      }
    } finally {
      await server.close();
    }
  });

  test('wrong or missing credentials fail the prepare', async () => {
    const dir = tempDir('http');
    dirs.push(dir);
    makeRemote(dir, FILES);
    const server = await httpRemote(dir, USER, PASSWORD);
    try {
      const wrong = gitWorkspace({
        root: join(dir, 'root1'),
        repository: server.url('remote.git'),
        isolation: 'none',
        credentials: () => ({ username: USER, password: 'wrong-password' }),
      });
      await expect(wrong.prepare(ticket('a'), signal())).rejects.toThrow(/git fetch failed/);
      const none = gitWorkspace({
        root: join(dir, 'root2'),
        repository: server.url('remote.git'),
        isolation: 'none',
      });
      await expect(none.prepare(ticket('a'), signal())).rejects.toThrow(/git fetch failed/);
    } finally {
      await server.close();
    }
  });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}
