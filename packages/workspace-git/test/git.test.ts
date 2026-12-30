import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, vi } from 'vitest';
import { makeRemote, pushBranch, sh } from './helpers/repos.js';
import { directory, local } from './helpers/workspace.js';

function remote() {
  const path = makeRemote(directory(), { 'src/a': 'original', b: 'b' });
  pushBranch(path, 'next', { 'src/a': 'next' });
  return { path, url: pathToFileURL(path).href };
}

test('clone only the selected repository, with independent directories and shallow branches', async () => {
  const { url } = remote();
  const ws = await local({ app: { url }, lib: { url, depth: 2 } });
  const exec = vi.spyOn(ws.sandbox, 'exec');
  for (const repository of [undefined, 'other', 'constructor']) {
    expect(await ws.git({ action: 'clone', repository })).toMatchObject({
      isError: true,
      text: expect.stringContaining('app, lib'),
    });
  }
  expect(exec).not.toHaveBeenCalled();
  mkdirSync(join(ws.repos, 'first copy'));
  expect(
    (
      await ws.git({
        action: 'clone',
        repository: 'app',
        dir: 'first copy',
        from: { branch: 'next' },
      })
    ).text,
  ).toBe('Cloned app into repos/first copy on next.');
  expect(readdirSync(ws.repos)).toEqual(['first copy']);
  expect(sh('git', ['rev-list', '--count', 'HEAD'], join(ws.repos, 'first copy')).trim()).toBe('1');
  expect((await ws.git({ action: 'clone', repository: 'app', dir: '' })).text).toContain(
    'repos/app on trunk',
  );
  expect(readFileSync(join(ws.repos, 'app/src/a'), 'utf8')).toBe('original');
  expect(readFileSync(join(ws.repos, 'first copy/src/a'), 'utf8')).toBe('next');
  await ws.git({ action: 'clone', repository: 'lib', from: { branch: 'next' } });
  expect(sh('git', ['rev-list', '--count', 'HEAD'], join(ws.repos, 'lib')).trim()).toBe('2');
  expect(exec.mock.calls.filter(([argv]) => argv.includes('clone'))).toHaveLength(3);
});

test('clone rejects missing branches and tags, leaving the target and temporary area empty', async () => {
  const { path, url } = remote();
  sh('git', ['tag', 'tag-only'], path);
  const ws = await local({ app: { url } });
  mkdirSync(join(ws.repos, 'app'));
  for (const branch of ['missing', 'tag-only']) {
    expect((await ws.git({ action: 'clone', from: { branch } })).isError).toBe(true);
    expect(readdirSync(join(ws.repos, 'app'))).toEqual([]);
    expect(readdirSync(join(ws.work, '.fyllo'))).toEqual([]);
  }
});

test('reject a file, symlink or occupied directory before contacting the remote', async () => {
  const ws = await local({ app: { url: remote().url } });
  writeFileSync(join(ws.repos, 'file'), '');
  symlinkSync('missing', join(ws.repos, 'link'));
  mkdirSync(join(ws.repos, 'existing'));
  writeFileSync(join(ws.repos, 'existing/.hidden'), '');
  const exec = vi.spyOn(ws.sandbox, 'exec');
  for (const dir of ['file', 'link', 'existing'])
    expect((await ws.git({ action: 'clone', dir })).isError).toBe(true);
  expect(exec.mock.calls.some(([argv]) => argv.includes('clone'))).toBe(false);
});

test('a late occupant is preserved, never moved into or overwritten', async () => {
  const ws = await local({ app: { url: remote().url } });
  const sandbox = ws.sandbox;
  const run = sandbox.exec;
  sandbox.exec = async (command, options) => {
    if (command.includes('checkout')) {
      mkdirSync(join(ws.repos, 'app'));
      writeFileSync(join(ws.repos, 'app/keep'), 'keep');
    }
    return run(command, options);
  };
  expect((await ws.git({ action: 'clone' })).isError).toBe(true);
  expect(readdirSync(join(ws.repos, 'app'))).toEqual(['keep']);
  expect(readdirSync(join(ws.work, '.fyllo'))).toEqual([]);
});

test('fetch once; a conflicting switch keeps edits, then tracking and local switches work offline', async () => {
  const { url } = remote();
  const ws = await local({ app: { url } });
  const tree = join(ws.repos, 'app');
  const switchTo = (branch: string) => ws.git({ action: 'switch', to: { branch } });
  await ws.git({ action: 'clone' });
  writeFileSync(join(tree, 'src/a'), 'changed');
  const exec = vi.spyOn(ws.sandbox, 'exec');
  const conflict = await switchTo('next');
  expect(conflict.isError).toBe(true);
  expect(conflict.text).toContain('Fetched next.');
  expect(conflict.text).toContain('Current branch: trunk');
  expect(conflict.text).toContain('would be overwritten');
  expect(readFileSync(join(tree, 'src/a'), 'utf8')).toBe('changed');
  sh('git', ['restore', 'src/a'], tree);
  writeFileSync(join(tree, 'b'), 'edited');
  expect((await switchTo('next')).isError).toBeUndefined();
  expect(readFileSync(join(tree, 'src/a'), 'utf8')).toBe('next');
  expect((await switchTo('trunk')).isError).toBeUndefined();
  expect(readFileSync(join(tree, 'b'), 'utf8')).toBe('edited');
  expect(
    exec.mock.calls.filter(([argv]) => argv.includes('fetch')).map(([argv]) => argv.slice(-2)),
  ).toEqual([[url, '+refs/heads/next:refs/remotes/origin/next']]);
}, 15000);

test('switching to a just-pushed branch preserves local ancestry in a shallow clone', async () => {
  const ws = await local({ app: { url: remote().url } });
  await ws.git({ action: 'clone' });
  const tree = join(ws.repos, 'app');
  const base = sh('git', ['rev-parse', 'origin/trunk'], tree);
  for (const message of ['one', 'two'])
    sh('git', ['commit', '-qm', message, '--allow-empty'], tree);
  const to = { branch: 'fix/app' };
  expect((await ws.git({ action: 'push', to })).isError).toBeUndefined();
  expect((await ws.git({ action: 'switch', to })).isError).toBeUndefined();
  expect(sh('git', ['rev-list', '--count', 'trunk'], tree).trim()).toBe('3');
  expect(sh('git', ['merge-base', 'origin/trunk', 'HEAD'], tree)).toBe(base);
});

test('fetch follows a rewritten remote branch without moving the local branch', async () => {
  const { path, url } = remote();
  const ws = await local({ app: { url } });
  const from = { branch: 'next' };
  const tree = join(ws.repos, 'app');
  const original = sh('git', ['rev-parse', 'next'], path);
  expect((await ws.git({ action: 'clone', from })).isError).toBeUndefined();

  // The bare remote rewinds next to its parent, as after a force push.
  sh('git', ['update-ref', 'refs/heads/next', 'trunk'], path);
  expect((await ws.git({ action: 'fetch', from })).isError).toBeUndefined();
  expect(sh('git', ['rev-parse', 'origin/next'], tree)).toBe(
    sh('git', ['rev-parse', 'trunk'], path),
  );
  expect(sh('git', ['rev-parse', 'HEAD'], tree)).toBe(original);
  expect(sh('git', ['rev-parse', 'next'], tree)).toBe(original);
});

test('fetch refreshes a diverged remote branch without changing local work', async () => {
  const { path, url } = remote();
  const ws = await local({ app: { url } });
  const from = { branch: 'next' };
  await ws.git({ action: 'clone', from });
  const tree = join(ws.repos, 'app');
  const git = (...args: string[]) => sh('git', args, tree);
  const base = git('rev-parse', 'HEAD');
  git('commit', '-qm', 'local', '--allow-empty');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(tree, 'b'), 'staged');
  git('add', 'b');
  writeFileSync(join(tree, 'b'), 'unstaged');

  const peer = directory();
  sh('git', ['clone', '-q', '-b', 'next', path, peer]);
  sh('git', ['commit', '-qm', 'peer', '--allow-empty'], peer);
  sh('git', ['push', '-q', 'origin', 'next'], peer);
  expect((await ws.git({ action: 'push', to: from })).isError).toBe(true);
  expect((await ws.git({ action: 'fetch', from })).isError).toBeUndefined();
  expect(git('rev-parse', 'origin/next')).toBe(sh('git', ['rev-parse', 'next'], path));
  expect(git('merge-base', 'HEAD', 'origin/next')).toBe(base);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('branch', '--show-current').trim()).toBe('next');
  expect(git('show', ':b')).toBe('staged');
  expect(readFileSync(join(tree, 'b'), 'utf8')).toBe('unstaged');
});

test('prepare preserves HEAD, index, edits and new files; clone never resets a checkout', async () => {
  const ws = await local({ app: { url: remote().url } });
  await ws.git({ action: 'clone', from: { branch: 'next' } });
  const tree = join(ws.repos, 'app');
  writeFileSync(join(tree, 'b'), 'staged');
  sh('git', ['add', 'b'], tree);
  writeFileSync(join(tree, 'b'), 'edited');
  writeFileSync(join(tree, 'new'), '');
  await ws.prepare();
  expect((await ws.git({ action: 'clone' })).isError).toBe(true);
  expect(sh('git', ['branch', '--show-current'], tree).trim()).toBe('next');
  expect(sh('git', ['status', '--porcelain'], tree)).toBe('MM b\n?? new\n');
  expect(sh('git', ['show', ':b'], tree)).toBe('staged');
});

test('switch and push require a matching repository and a worktree root', async () => {
  const ws = await local({ app: { url: remote().url }, lib: { url: 'https://example.com/lib' } });
  await ws.git({ action: 'clone', repository: 'app' });
  for (const action of ['push', 'switch'] as const) {
    const result = await ws.git({ action, repository: 'lib', dir: 'app', to: { branch: 'next' } });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/repos\/app.*lib.*origin/);
  }
  symlinkSync('app/src', join(ws.repos, 'nested'));
  expect(
    (await ws.git({ action: 'push', repository: 'app', dir: 'nested', to: { branch: 'next' } }))
      .text,
  ).toContain('not a worktree root');
});

test('push sends HEAD only, reports new, unchanged and updated refs, and respects rejection', async () => {
  const { path, url } = remote();
  const ws = await local({ app: { url } });
  await ws.git({ action: 'clone' });
  const tree = join(ws.repos, 'app');
  const push = (branch: string) => ws.git({ action: 'push', to: { branch } });
  writeFileSync(join(tree, 'b'), 'staged');
  sh('git', ['add', 'b'], tree);
  writeFileSync(join(tree, 'b'), 'unstaged');
  expect((await push('fix/app')).text).toContain('new branch');
  expect(sh('git', ['show', 'fix/app:b'], path)).toBe('b');
  expect((await push('fix/app')).text).toContain('up to date');
  sh('git', ['commit', '-qm', 'edit'], tree);
  expect((await push('fix/app')).text).toContain('updated');
  expect(sh('git', ['show', 'fix/app:b'], path)).toBe('staged');
  const before = sh('git', ['rev-parse', 'next'], path);
  const refused = await push('next');
  expect(refused.isError).toBe(true);
  expect(refused.text).toMatch(/rejected/);
  expect(sh('git', ['rev-parse', 'next'], path)).toBe(before);
}, 15000);

test('a remote without a commit cannot install an empty worktree', async () => {
  const path = directory();
  sh('git', ['init', '--bare', '-q', '-b', 'trunk'], path);
  const ws = await local({ app: { url: path } });
  const result = await ws.git({ action: 'clone' });
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('HEAD commit') });
  expect(readdirSync(ws.repos)).toEqual([]);
});

test('a lost move reply never removes the installed tree', async () => {
  const ws = await local({ app: { url: remote().url } });
  const run = ws.sandbox.exec;
  ws.sandbox.exec = async (args, options) => {
    const value = await run(args, options);
    if (args.at(-1)?.startsWith('.fyllo/') && args[0] === '/bin/sh')
      throw new Error('untrusted diagnostics');
    return value;
  };
  const failed = await ws.git({ action: 'clone' });
  expect(failed.text).toContain('Check repos/app to confirm the move');
  expect(failed.text).not.toContain('untrusted diagnostics');
  expect(readFileSync(join(ws.repos, 'app/src/a'), 'utf8')).toBe('original');
});

test('failed checkout and failed cleanup are reported together', async () => {
  const ws = await local({ app: { url: remote().url } });
  const run = ws.sandbox.exec;
  ws.sandbox.exec = async (args, opts) => {
    if (!args.includes('checkout') && args[0] !== 'rm') return run(args, opts);
    const output = args[0] === 'rm' ? 'cleanup diagnostics' : 'checkout diagnostics';
    return { exitCode: 1, signal: null, durationMs: 1, output, totalChars: output.length };
  };
  const failed = await ws.git({ action: 'clone' });
  expect(failed.text).toBe(
    'Checkout: Exit code 1.\nTemporary clone cleanup failed.\ncheckout diagnostics',
  );
  expect(readdirSync(ws.repos)).toEqual([]);
});
