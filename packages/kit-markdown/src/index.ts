import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { type ToolResult, toolInput, type WorkerKit } from '@fyllo-agent/core';

/**
 * A document under `root`, or the sorted list of files under a directory (no dotfiles). A path
 * that leaves `root`, also through a symlink, is a tool error: the model chooses it.
 */
export async function readDocument(root: string, path: string): Promise<ToolResult> {
  const file = await realpath(join(root, path));
  if (relative(root, file).split(sep)[0] === '..')
    return { isError: true, text: `Path outside the collection: ${path}` };
  if (!(await stat(file)).isDirectory()) return { text: await readFile(file, 'utf8') };
  const entries = await readdir(file, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(file, join(entry.parentPath, entry.name)))
    .filter((name) => !name.split(sep).some((part) => part.startsWith('.')))
    .sort();
  return { text: files.join('\n') };
}

export async function markdownKnowledge(options: {
  /** Prefix of the tool name: `<name>_docs_read`. */
  name: string;
  /** A directory with `index.md` and any other documents. */
  dir: string;
  /** Heading of the instructions. Default: `<name> knowledge`. */
  title?: string;
}): Promise<WorkerKit> {
  const { name, title = `${options.name} knowledge` } = options;
  const root = await realpath(options.dir);
  const index = await readFile(join(root, 'index.md'), 'utf8');
  const tool = `${name}_docs_read`;
  return {
    instructions: `## ${title}\nRead more with \`${tool}({ path })\`. Paths are relative to this collection; omit \`path\` to list every document.\n\n${index}`,
    tools: [
      {
        name: tool,
        risk: 'read',
        description: `Read a document from ${title}, or list documents.`,
        input: toolInput<{ path?: string }>({
          jsonSchema: { type: 'object', properties: { path: { type: 'string' } } },
          validate: (value) => ({ value: value as { path?: string } }),
        }),
        invoke: ({ path }) => readDocument(root, path ?? '.'),
      },
    ],
  };
}
