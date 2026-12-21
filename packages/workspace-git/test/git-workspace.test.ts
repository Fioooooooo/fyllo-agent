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
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { sandboxedWorkspaceContract } from '@fyllo-agent/testing/contract';
import { afterEach, describe, expect, test } from 'vitest';
import type { GitWorkspaceOptions } from '../src/git-workspace.js';
import { gitWorkspace } from '../src/git-workspace.js';
import { localGit } from './helpers/local.js';
import { httpRemote, makeRemote, pushBranch, sh, tempDir, ticket } from './helpers/repos.js';

const signal = () => new AbortController().signal;
const FILES = { 'src/app.js': 'export const greet = () => "helo";\n', 'README.md': '# app\n' };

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
  const ws = localGit({ root, repository: remote, ...options });
  return { dir, remote, root, ws };
}

const git = (cwd: string, ...args: string[]) => sh('git', args, cwd).trim();

describe('prepare', () => {
  test("a clone on the ticket's branch, from the default branch, origin set to the repository", async () => {
    const { ws, remote } = setup();
    const t = ticket('a');
    const handle = await ws.prepare(t, signal());

    expect(handle.id).toBe(`git-${t.shortName}`);
    expect(handle.cwd).toBe('remote');
    expect(handle.env).toMatchObject({ GIT_AUTHOR_NAME: 'Fyllo', GIT_TERMINAL_PROMPT: '0' });
    const repo = ws.path(t);
    expect(readFileSync(join(repo, 'src/app.js'), 'utf8')).toBe(FILES['src/app.js']);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(`fyllo/${t.shortName}`);
    expect(git(repo, 'remote', 'get-url', 'origin')).toBe(remote);
    // A clone, not a worktree: its .git is a directory of its own.
    expect(statSync(join(repo, '.git')).isDirectory()).toBe(true);
    // The default branch was found ('trunk', not an assumed 'main').
    expect(git(repo, 'rev-parse', 'origin/trunk')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(handle.describe).toContain(`on the branch \`fyllo/${t.shortName}\``);
    expect(handle.describe).toContain('It started from `trunk` at');
    expect(git(repo, 'diff', 'origin/trunk')).toBe('');
    expect(ws.branchName(t)).toBe(`fyllo/${t.shortName}`);
  });

  test('a mirror per repository, shared by tickets; each ticket its own clone', async () => {
    const { ws, root } = setup();
    const a = await ws.prepare(ticket('a'), signal());
    const b = await ws.prepare(ticket('b'), signal());
    expect(a.id).not.toBe(b.id);
    expect(readdirSync(join(root, 'mirrors'))).toHaveLength(1);
  });

  test("continues the ticket's branch when the repository already has it", async () => {
    const { ws, remote } = setup();
    const t = ticket('a');
    pushBranch(remote, `fyllo/${t.shortName}`, { 'src/app.js': 'pushed before\n' });
    const handle = await ws.prepare(t, signal());
    expect(readFileSync(join(ws.path(t), 'src/app.js'), 'utf8')).toBe('pushed before\n');
    expect(handle.describe).toContain('It continues the branch as the repository had it');
  });

  test('again: the same checkout with its changes, without fetching', async () => {
    const { ws, remote } = setup();
    const t = ticket('a');
    const first = await ws.prepare(t, signal());
    writeFileSync(join(ws.path(t), 'work.txt'), 'in progress');
    rmSync(remote, { recursive: true, force: true }); // a fetch would fail now
    const again = await ws.prepare(t, signal());
    expect(again.id).toEqual(first.id);
    expect(readFileSync(join(ws.path(t), 'work.txt'), 'utf8')).toBe('in progress');
  });

  test('a half-made checkout from a crash is removed and made again', async () => {
    const { ws, root } = setup();
    const t = ticket('a');
    const leftover = join(root, 'sandboxes', t.shortName, 'work', '.fyllo', 'tmp-remote');
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'junk'), 'x');
    await ws.prepare(t, signal());
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(join(ws.path(t), 'junk'))).toBe(false);
    expect(existsSync(join(ws.path(t), 'src/app.js'))).toBe(true);
  });

  test('a base the repository lacks is permanent', async () => {
    const { dir, remote } = setup();
    const noBase = localGit({
      root: join(dir, 'root-nobase'),
      repository: { url: remote, base: 'nope' },
    });
    const failure = noBase.prepare(ticket('a'), signal());
    await expect(failure).rejects.toBeInstanceOf(PermanentError);
    await expect(failure).rejects.toThrow(/no branch, tag or commit 'nope'/);
  });
});

describe('release', () => {
  test('destroy removes the checkout and its home; the mirror stays', async () => {
    const { ws, root } = setup();
    const t = ticket('a');
    await ws.prepare(t, signal());
    await ws.release(t, 'destroy');
    expect(existsSync(join(root, 'sandboxes', t.shortName))).toBe(false);
    expect(readdirSync(join(root, 'mirrors'))).toHaveLength(1);
  });

  test('keep keeps the work, commits included, for a person to look at', async () => {
    const { ws } = setup();
    const t = ticket('a');
    await ws.prepare(t, signal());
    const repo = ws.path(t);
    writeFileSync(join(repo, 'src/app.js'), 'fixed\n');
    sh('git', ['commit', '--quiet', '-am', 'fix'], repo);
    await ws.release(t, 'keep');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('fix');
    expect((await ws.prepare(t, signal())).cwd).toBe('remote');
  });

  test('of a workspace that was never prepared succeeds', async () => {
    const { ws } = setup();
    await ws.release(ticket('never'), 'destroy');
    await ws.release(ticket('never'), 'keep');
  });

  test('twice, in both modes, succeeds', async () => {
    const { ws } = setup();
    const t = ticket('a');
    await ws.prepare(t, signal());
    await ws.release(t, 'keep');
    await ws.release(t, 'keep');
    await ws.release(t, 'destroy');
    await ws.release(t, 'destroy');
  });

  test('of one ticket leaves another alone', async () => {
    const { ws } = setup();
    const b = await ws.prepare(ticket('b'), signal());
    await ws.prepare(ticket('a'), signal());
    await ws.release(ticket('a'), 'destroy');
    expect((await ws.prepare(ticket('b'), signal())).id).toBe(b.id);
  });
});

describe('credentials', () => {
  const USER = 'x-access-token';
  const PASSWORD = 'ghs_testTokenValue1234567890abcdef';

  test('prepare and push over HTTP: credentials asked for each command', async () => {
    const dir = tempDir('http');
    dirs.push(dir);
    const remote = makeRemote(dir, FILES);
    const server = await httpRemote(dir, USER, PASSWORD);
    try {
      const url = server.url('remote.git');
      const asked: string[] = [];
      const ws = localGit({
        root: join(dir, 'root'),
        repository: url,
        credentials: (u) => {
          asked.push(u);
          return { username: USER, password: PASSWORD };
        },
      });
      const t = ticket('a');
      await ws.prepare(t, signal());
      const repo = ws.path(t);
      expect(readFileSync(join(repo, 'src/app.js'), 'utf8')).toBe(FILES['src/app.js']);
      expect(git(repo, 'remote', 'get-url', 'origin')).toBe(url);

      writeFileSync(join(repo, 'src/app.js'), 'fixed\n');
      git(repo, 'commit', '--quiet', '-am', 'fix');
      await ws.push(t, { signal: signal() });
      expect(git(remote, 'rev-parse', `refs/heads/fyllo/${t.shortName}`)).toBe(
        git(repo, 'rev-parse', 'HEAD'),
      );
      expect(asked).toEqual([url, url]); // the prepare's fetch and the push
      expect(server.requests.some((r) => r.user === USER)).toBe(true);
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
      const wrong = localGit({
        root: join(dir, 'root1'),
        repository: server.url('remote.git'),
        credentials: () => ({ username: USER, password: 'wrong-password' }),
      });
      await expect(wrong.prepare(ticket('a'), signal())).rejects.toThrow(/git fetch failed/);
      const none = localGit({
        root: join(dir, 'root2'),
        repository: server.url('remote.git'),
      });
      await expect(none.prepare(ticket('a'), signal())).rejects.toThrow(/git fetch failed/);
    } finally {
      await server.close();
    }
  });
});

test.each(['tag', 'commit'])(
  'checkout with a %s base carries only the selected base ref',
  async (kind) => {
    const { remote, root } = setup();
    const commit = git(remote, 'rev-parse', 'HEAD');
    git(remote, 'tag', 'v1');
    const ws = localGit({
      root,
      repository: { url: remote, base: kind === 'tag' ? 'v1' : commit },
    });
    const t = ticket(kind);
    await ws.prepare(t, signal());
    expect(
      git(ws.path(t), 'for-each-ref', '--format=%(refname)', 'refs/tags', 'refs/remotes'),
    ).toBe(kind === 'tag' ? 'refs/tags/v1' : '');
  },
);

sandboxedWorkspaceContract('Git workspace', async () => {
  const { remote, root } = setup();
  return {
    backend: localSandbox({ root: join(root, 'sandboxes') }),
    workspace: gitWorkspace({ root, repository: remote }),
  };
});
