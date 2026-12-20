import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolContext, ToolDefinition } from '@fyllo-agent/core';
import { beforeEach, expect, test } from 'vitest';
import { agentSkills } from '../src/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fyllo-skills-'));
  return () => rm(dir, { recursive: true, force: true });
});
async function skill(name: string, description: string, declared = name) {
  await mkdir(join(dir, name));
  await writeFile(
    join(dir, name, 'SKILL.md'),
    `---\nname: ${declared}\nmetadata:\n  description: ignored\ndescription: ${description}\n---\nRead notes.md`,
  );
}
test('frontmatter, included skills and the configured tool name', async () => {
  await skill('a', 'Plain');
  await skill('b', "'Single'", '"b"');
  await skill('c', '|\n  Line one\n  Line two');
  await skill('d', '>\n  Folded\n  line');
  await skill('e', '"Double"');
  const all = await agentSkills({ dir });
  expect(all.tools?.[0]?.name).toBe('skill_read');
  for (const text of [
    'a: Plain',
    'b: Single',
    'c: Line one\nLine two',
    'd: Folded line',
    'e: Double',
  ])
    expect(all.instructions).toContain(text);
  await expect(agentSkills({ dir, only: ['unknown'] })).rejects.toThrow('unknown');
  const kit = await agentSkills({ dir, only: ['a'], toolName: 'shop_skill' });
  expect(kit.instructions).not.toContain('Single');
  expect(kit.instructions).toContain('shop_skill({ name, file })');
  const tool = kit.tools?.[0] as ToolDefinition;
  expect(tool).toMatchObject({ name: 'shop_skill', risk: 'read' });
  const read = (name: string, file?: string) => tool.invoke({ name, file }, {} as ToolContext);
  await writeFile(join(dir, 'a', 'notes.md'), 'notes');
  await symlink(join(dir, 'b', 'SKILL.md'), join(dir, 'a', 'escape'));
  expect((await read('a')).text).toContain('Read notes.md\n\nFiles in this skill:\nnotes.md');
  expect(await read('a', 'notes.md')).toEqual({ text: 'notes' });
  for (const file of ['escape', '../b/SKILL.md', dir])
    expect((await read('a', file)).isError).toBe(true);
  expect((await read('b')).isError).toBe(true);
});
test.each(['mismatch', 'duplicate', 'long', 'malformed'])(
  'names the offending file: %s',
  async (reason) => {
    if (reason === 'duplicate') await skill('a', 'first');
    await skill(
      'b',
      reason === 'long' ? 'x'.repeat(1025) : reason === 'malformed' ? '"bad' : 'second',
      ['duplicate', 'mismatch'].includes(reason) ? 'a' : 'b',
    );
    await expect(agentSkills({ dir })).rejects.toThrow('b/SKILL.md');
  },
);
