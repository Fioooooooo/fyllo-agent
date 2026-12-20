import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext, ToolDefinition } from '@fyllo-agent/core';
import { expect, test } from 'vitest';
import { markdownKnowledge } from '../src/index.js';

test('index at assembly, fresh documents and confined paths at call time', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'fyllo-markdown-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'docs');
  await mkdir(join(dir, 'services'), { recursive: true });
  const options = { dir, name: 'shop' };
  await expect(markdownKnowledge(options)).rejects.toThrow('write an index.md');
  await writeFile(join(dir, 'index.md'), 'Services');
  await expect(markdownKnowledge({ ...options, maxIndexChars: 2 })).rejects.toThrow('exceeds');
  const kit = await markdownKnowledge(options);
  expect(kit.instructions).toContain(
    '## shop knowledge\nRead more with `shop_docs_read({ path })`',
  );
  expect(kit.instructions).toContain('Services');
  const tool = kit.tools?.[0] as ToolDefinition;
  expect(tool).toMatchObject({ name: 'shop_docs_read', risk: 'read' });
  const read = (path?: string) => tool.invoke({ path }, {} as ToolContext);
  await writeFile(join(dir, '.hidden'), 'private');
  await writeFile(join(root, 'private'), 'outside');
  await symlink(join(root, 'private'), join(dir, 'escape'));
  const path = 'services/payments.md';
  await writeFile(join(dir, path), 'first');
  expect(await read()).toEqual({ text: 'index.md\nservices/payments.md' });
  expect(await read('services')).toEqual({ text: 'payments.md' });
  expect(await read(path)).toEqual({ text: 'first' });
  await writeFile(join(dir, path), 'second');
  expect(await read(path)).toEqual({ text: 'second' });
  await writeFile(join(dir, 'binary'), Buffer.from([0]));
  for (const name of ['binary', 'escape', dir, 'services/../index.md'])
    expect((await read(name)).isError).toBe(true);
  expect((await read('missing')).text).toBe("No document 'missing'. Omit path to list documents.");
});
