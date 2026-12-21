import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { readDocument } from '../../src/shell/document.js';

test('reads documents, lists files and keeps paths inside the root', async ({ onTestFinished }) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'fyllo-document-')));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'docs');
  await mkdir(join(root, 'b'), { recursive: true });
  await writeFile(join(root, 'b', 'two.md'), 'two');
  await writeFile(join(root, 'a.md'), 'one');
  await writeFile(join(root, '.hidden'), 'hidden');
  await writeFile(join(base, 'outside'), 'outside');
  await symlink(join(base, 'outside'), join(root, 'escape'));
  expect(await readDocument(root, '.')).toEqual({ text: 'a.md\nb/two.md' });
  expect(await readDocument(root, 'b')).toEqual({ text: 'two.md' });
  expect(await readDocument(root, 'b/../a.md')).toEqual({ text: 'one' });
  for (const path of ['escape', '../outside'])
    expect((await readDocument(root, path)).isError).toBe(true);
});
