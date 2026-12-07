import { describe, expect, test } from 'vitest';
import { workspaceContract } from './contract/workspace.js';
import { fakeWorkspace } from './fake-workspace.js';

workspaceContract('fakeWorkspace', async () => ({ provider: fakeWorkspace() }));

describe('fakeWorkspace', () => {
  const info = {
    id: 't1',
    title: 'Fix it',
    shortName: 'p-fix-it-t1',
    playbook: 'p',
    playbookVersion: 1,
    stage: 's',
    status: 'open' as const,
    data: {},
  };
  const ctx = (workspace?: { id: string; env: Record<string, string>; describe: string }) => ({
    ticket: info,
    signal: new AbortController().signal,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    secrets: { get: async () => '' },
    sources: {
      read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
    },
    ...(workspace ? { workspace } : {}),
  });

  test('files per ticket; the tools work on the handle; destroy removes them, keep keeps them', async () => {
    const ws = fakeWorkspace({ files: { 'README.md': 'hello' } });
    const handle = await ws.prepare(info, new AbortController().signal);
    expect(handle).toMatchObject({ id: 'fake-p-fix-it-t1', cwd: '/workspaces/p-fix-it-t1' });
    const [list, read, write] = ws.tools;
    await write?.invoke({ path: 'src/a.ts', content: 'x' }, ctx(handle));
    expect((await list?.invoke({}, ctx(handle)))?.text).toBe('README.md\nsrc/a.ts');
    expect((await list?.invoke({ dir: 'src' }, ctx(handle)))?.text).toBe('src/a.ts');
    expect(await read?.invoke({ path: 'nope' }, ctx(handle))).toEqual({
      text: "No file 'nope'.",
      isError: true,
    });
    await ws.release(info, 'keep');
    expect(ws.state('t1')).toBe('kept');
    expect(ws.files('t1')).toEqual({ 'README.md': 'hello', 'src/a.ts': 'x' });
    await ws.release(info, 'destroy');
    expect(ws.files('t1')).toBeUndefined();
    await expect(
      read?.invoke({ path: 'README.md' }, ctx(handle)) ?? Promise.resolve(),
    ).rejects.toThrow('no workspace is prepared for this ticket');
    expect(ws.calls).toEqual([
      { op: 'prepare', ticket: 't1' },
      { op: 'release', ticket: 't1', mode: 'keep' },
      { op: 'release', ticket: 't1', mode: 'destroy' },
    ]);
  });

  test('paths stay inside the workspace', async () => {
    const [, read] = fakeWorkspace().tools;
    for (const path of ['/etc/passwd', '../x', 'a/../../b', '', 'a\\b']) {
      const result = await read?.input['~standard'].validate({ path });
      expect(result?.issues?.[0]?.message).toBe('must be a relative path inside the workspace');
    }
    expect(await read?.input['~standard'].validate({ path: './a//b' })).toEqual({
      value: { path: 'a/b' },
    });
  });
});
