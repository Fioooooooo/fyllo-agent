import { describe, expect, test } from 'vitest';
import { fakeWorkspace } from '../src/fake-workspace.js';
import { toolContext } from '../src/tool-context.js';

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
  const ctx = (workspace?: { id: string; env: Record<string, string>; describe: string }) =>
    toolContext({ ticket: info, ...(workspace ? { workspace } : {}) });

  test('files per ticket; the tools work on the handle; destroy removes them, keep keeps them', async () => {
    const ws = fakeWorkspace({ files: { 'README.md': 'hello' } });
    const handle = await ws.prepare(info, new AbortController().signal);
    expect(handle).toMatchObject({ id: 'fake-p-fix-it-t1', cwd: '/workspaces/p-fix-it-t1' });
    const [read, write] = ws.tools;
    await write?.invoke({ path: 'src/a.ts', content: 'x' }, ctx(handle));
    expect((await read?.invoke({ path: 'src/a.ts' }, ctx(handle)))?.text).toBe('x');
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
});
