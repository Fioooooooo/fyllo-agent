import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type ToolResult, toolInput, type WorkerKit } from '@fyllo-agent/core';

const fail = (text: string): ToolResult => ({ isError: true, text });

async function list(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !path.split(sep).some((part) => part.startsWith('.')))
    .sort()
    .slice(0, 1000);
}

async function document(root: string, path: string): Promise<ToolResult> {
  if (isAbsolute(path) || path.split(sep).includes('..'))
    return fail('Use a relative path without ..');
  try {
    const file = await realpath(join(root, path));
    if (relative(root, file).split(sep)[0] === '..') return fail('Path outside collection');
    if ((await stat(file)).isDirectory()) return { text: (await list(file)).join('\n') };
    const bytes = await readFile(file);
    return bytes.includes(0) ? fail('not a text document') : { text: bytes.toString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return fail(`No document '${path}'. Omit path to list documents.`);
    throw error;
  }
}
export async function markdownKnowledge(options: {
  /** Prefix of the tool name: `<name>_docs_read`. Matches `^[a-z0-9_]{1,40}$`. */
  name: string;
  /** A directory with `index.md` and any other documents. */
  dir: string;
  /** Heading of the instructions. Default: `<name> knowledge`. */
  title?: string;
  /** `index.md` larger than this throws. Default 8,000 characters. */
  maxIndexChars?: number;
}): Promise<WorkerKit> {
  const { name, title = `${options.name} knowledge`, maxIndexChars = 8000 } = options;
  if (!/^[a-z0-9_]{1,40}$/.test(name)) throw new Error(`Invalid collection name '${name}'`);
  const root = await realpath(options.dir);
  const index = await document(root, 'index.md');
  if (index.isError)
    throw new Error(`write an index.md: it is what the Worker reads first. ${index.text}`);
  if (index.text.length > maxIndexChars)
    throw new Error(`index.md exceeds ${maxIndexChars} characters`);
  const tool = `${name}_docs_read`;
  return {
    instructions: `## ${title}\nRead more with \`${tool}({ path })\`. Paths are relative to this collection; omit \`path\` to list every document.\n\n${index.text}`,
    tools: [
      {
        name: tool,
        risk: 'read',
        description: `Read a document from ${title}, or list documents.`,
        input: toolInput<{ path?: string }>({
          jsonSchema: { type: 'object', properties: { path: { type: 'string' } } },
          validate: (value) => ({ value: value as { path?: string } }),
        }),
        async invoke({ path }) {
          return document(root, path ?? '.');
        },
      },
    ],
  };
}
