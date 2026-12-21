import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { ToolResult } from '../spi/runtime.js';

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
