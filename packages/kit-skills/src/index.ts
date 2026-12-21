import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { toolInput, type WorkerKit } from '@fyllo-agent/core';
import { readDocument } from '@fyllo-agent/kit-markdown';

function metadata(text: string, file: string) {
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf('---', 1);
  const invalid = new Error(`${file}: invalid name or description`);
  if (lines[0] !== '---' || end < 0) throw invalid;
  const fields = new Map<string, string>();
  for (let i = 1; i < end; i++) {
    const match = /^(name|description):\s*(.*)$/.exec(lines[i] as string);
    if (!match) continue;
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    if (value === '|' || value === '>') {
      const block: string[] = [];
      while (i + 1 < end && /^(\s|$)/.test(lines[i + 1] as string))
        block.push((lines[++i] as string).trim());
      value = block.join(value === '|' ? '\n' : ' ').trim();
    } else if (value.startsWith('"') || value.startsWith("'")) {
      if (value.length < 2 || value.at(-1) !== value[0]) throw invalid;
      value = value.slice(1, -1);
    }
    if (!value.trim()) throw invalid;
    fields.set(key, value);
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !description) throw invalid;
  return { name, description };
}

export async function agentSkills(options: {
  dir: string;
  /** Only these skills. Default: every skill in `dir`. Unknown names throw. */
  only?: string[];
  /** Default `skill_read`. */
  toolName?: string;
}): Promise<WorkerKit> {
  const { dir, only, toolName = 'skill_read' } = options;
  const skills = new Map<string, { root: string; description: string }>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = await realpath(join(dir, entry.name));
    const file = join(root, 'SKILL.md');
    if (!(await readdir(root)).includes('SKILL.md')) continue;
    const { name, description } = metadata((await readDocument(root, 'SKILL.md')).text, file);
    skills.set(name, { root, description });
  }
  const names = only ?? [...skills.keys()];
  const summaries = names.map((name) => {
    const skill = skills.get(name);
    if (!skill) throw new Error(`Unknown skill '${name}'`);
    return `- ${name}: ${skill.description}`;
  });
  return {
    instructions: `## Skills\nA skill holds instructions for one kind of task. When a task matches a skill, read it with \`${toolName}({ name })\` before you start, and follow it. Read other files a skill mentions with \`${toolName}({ name, file })\`.\n\n${summaries.join('\n')}`,
    tools: [
      {
        name: toolName,
        risk: 'read',
        description: 'Read an included skill or one of its files.',
        input: toolInput<{ name: string; file?: string }>({
          jsonSchema: {
            type: 'object',
            properties: { name: { type: 'string' }, file: { type: 'string' } },
            required: ['name'],
          },
          validate: (value) => ({ value: value as { name: string; file?: string } }),
        }),
        async invoke({ name, file }) {
          if (!names.includes(name))
            return {
              isError: true,
              text: `Unknown skill '${name}'. Choose from: ${names.join(', ')}`,
            };
          const { root } = skills.get(name) as { root: string };
          if (file !== undefined) return readDocument(root, file);
          const skill = await readDocument(root, 'SKILL.md');
          const files = (await readDocument(root, '.')).text
            .split('\n')
            .filter((path) => path !== 'SKILL.md');
          return { text: `${skill.text}\n\nFiles in this skill:\n${files.join('\n')}` };
        },
      },
    ],
  };
}
