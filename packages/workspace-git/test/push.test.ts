// Pushing a ticket's branch (design 02, "Pushing"): fetched from the checkout into the mirror,
// pushed fast-forward only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { type GitWorkspaceOptions, gitWorkspace } from '../src/git-workspace.js';
import { GitPushError } from '../src/push.js';
import { httpRemote, makeRemote, sh, tempDir, ticket } from './helpers/repos.js';

const signal = () => new AbortController().signal;
const git = (cwd: string, ...args: string[]) => sh('git', args, cwd).trim();

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function setup(options: Partial<GitWorkspaceOptions> = {}) {
  const dir = tempDir('push');
  dirs.push(dir);
  const remote = makeRemote(dir, { 'app.js': 'v1\n' });
  const ws = gitWorkspace({
    root: join(dir, 'root'),
    repository: remote,
    ...options,
  });
  return { dir, remote, ws };
}

/** A commit in the ticket's checkout, as the worker's commands make one. */
function commit(repo: string, file: string, text: string): string {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', `change ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
}

async function pushError(promise: Promise<unknown>): Promise<GitPushError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GitPushError);
  return error as GitPushError;
}

describe('push', () => {
  test("creates the ticket's branch, then fast-forwards it; the mirror follows", async () => {
    const { ws, remote, dir } = setup();
    const t = ticket('a');
    const repo = (await ws.prepare(t, signal())).cwd as string;
    const first = commit(repo, 'app.js', 'v2\n');

    const created = await ws.push(t, { signal: signal() });
    expect(created).toEqual({
      url: remote,
      branch: `fyllo/${t.shortName}`,
      commit: first,
      created: true,
      upToDate: false,
    });
    expect(git(remote, 'rev-parse', `refs/heads/fyllo/${t.shortName}`)).toBe(first);

    const second = commit(repo, 'app.js', 'v3\n');
    expect(await ws.push(t, { signal: signal() })).toMatchObject({
      commit: second,
      created: false,
      upToDate: false,
    });
    expect(await ws.push(t, { signal: signal() })).toMatchObject({
      commit: second,
      upToDate: true,
    });
    expect(git(remote, 'rev-parse', `refs/heads/fyllo/${t.shortName}`)).toBe(second);
    // Nothing is left behind in the ticket's directory.
    expect(
      sh('ls', ['-A', join(dir, 'root', 'tickets', t.shortName)])
        .trim()
        .split('\n')
        .sort(),
    ).toEqual(['home', 'repo', 'workspace.json']);

    // A resumed ticket continues from what was pushed.
    await ws.release(t, 'destroy');
    const again = (await ws.prepare(t, signal())).cwd as string;
    expect(git(again, 'rev-parse', 'HEAD')).toBe(second);
    expect(await ws.checkout(t)).toMatchObject({
      startedFrom: 'branch',
      branch: `fyllo/${t.shortName}`,
    });
  });

  test('only the ticket branch is pushed, whatever else the checkout has', async () => {
    const { ws, remote } = setup();
    const t = ticket('b');
    const repo = (await ws.prepare(t, signal())).cwd as string;
    commit(repo, 'app.js', 'mine\n');
    git(repo, 'checkout', '--quiet', '-b', 'other');
    commit(repo, 'app.js', 'other\n');
    git(repo, 'tag', 'v9');
    await ws.push(t, { signal: signal() });
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe(
      [`refs/heads/fyllo/${t.shortName}`, 'refs/heads/trunk'].join('\n'),
    );
  });

  test('nothing to push, no checkout', async () => {
    const { ws } = setup();
    const t = ticket('c');
    await ws.prepare(t, signal());
    expect(await pushError(ws.push(t, { signal: signal() }))).toMatchObject({
      code: 'nothing_to_push',
    });
    expect(await pushError(ws.push(ticket('never'), { signal: signal() }))).toMatchObject({
      code: 'no_checkout',
    });
    expect(await ws.checkout(ticket('never'))).toBeUndefined();
  });

  test('a branch that changed on the repository is not overwritten', async () => {
    const { ws, remote } = setup();
    const t = ticket('d');
    const repo = (await ws.prepare(t, signal())).cwd as string;
    commit(repo, 'app.js', 'v2\n');
    await ws.push(t, { signal: signal() });
    // A person pushes to the ticket's branch.
    const person = mkdtempSync(join(tmpdir(), 'fyllo-person-'));
    dirs.push(person);
    git(person, 'clone', '--quiet', '--branch', `fyllo/${t.shortName}`, remote, '.');
    const theirs = commit(person, 'notes.md', 'by a person\n');
    git(person, 'push', '--quiet', 'origin', `fyllo/${t.shortName}`);

    commit(repo, 'app.js', 'v3\n');
    const error = await pushError(ws.push(t, { signal: signal() }));
    expect(error.code).toBe('not_fast_forward');
    expect(error.message).toMatch(/has commits this branch doesn't/);
    expect(git(remote, 'rev-parse', `refs/heads/fyllo/${t.shortName}`)).toBe(theirs);

    // Rewritten history is refused the same way.
    git(repo, 'commit', '--quiet', '--amend', '-m', 'rewritten');
    expect((await pushError(ws.push(t, { signal: signal() }))).code).toBe('not_fast_forward');
  });

  test('credentials reach git for the push, for one command only', async () => {
    const dir = tempDir('push-http');
    dirs.push(dir);
    makeRemote(join(dir, 'srv'), { 'app.js': 'v1\n' });
    const server = await httpRemote(join(dir, 'srv'), 'bot', 'tok-123456789');
    try {
      const url = server.url('remote.git');
      const asked: string[] = [];
      const ws = gitWorkspace({
        root: join(dir, 'root'),
        repository: url,
        credentials: (u) => {
          asked.push(u);
          return { username: 'bot', password: 'tok-123456789' };
        },
      });
      const t = ticket('f');
      const repo = (await ws.prepare(t, signal())).cwd as string;
      const c = commit(repo, 'app.js', 'v2\n');
      await ws.push(t, { signal: signal() });
      expect(
        git(join(dir, 'srv', 'remote.git'), 'rev-parse', `refs/heads/fyllo/${t.shortName}`),
      ).toBe(c);
      expect(asked).toEqual([url, url]); // the prepare's fetch and the push
      expect(server.requests.some((r) => r.user === 'bot')).toBe(true);
    } finally {
      await server.close();
    }
  });
});
