import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

/** A path the tools may use: where it really is, and how to name it to the model. */
export interface Located {
  /** The absolute path on the host, symlinks resolved (for a new file: its resolved parent). */
  abs: string;
  /** Relative to the checkout's real root; `.` for the root itself. */
  rel: string;
}

export class PathRefused extends Error {}

/**
 * Where `rel` (already confined by its text) really is inside the checkout at `root`. The
 * worker's commands can create symlinks, so the real location is checked, not the text: a path
 * whose real location is outside the checkout is refused. `forWrite` allows a file that doesn't
 * exist yet (its nearest existing parent is checked) and refuses anything inside `.git`.
 *
 * A command running at the same moment could still swap a directory for a symlink between this
 * check and the access; containers (where commands run apart from the host) close that gap.
 */
export async function locate(root: string, rel: string, forWrite = false): Promise<Located> {
  const realRoot = await realpath(root);
  const target = rel === '.' ? realRoot : join(realRoot, rel);
  let abs: string;
  try {
    abs = await realpath(target);
  } catch (e) {
    if (!forWrite || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw notFound(rel, e);
    // A new file: resolve the nearest existing parent; the missing parts are created as plain
    // directories, so they can't lead anywhere else.
    if (await isDanglingLink(target)) throw new PathRefused(`'${rel}' is a symlink`);
    let existing = dirname(target);
    const missing = [target.slice(existing.length + 1)];
    for (;;) {
      try {
        abs = join(await realpath(existing), ...missing);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        if (await isDanglingLink(existing))
          throw new PathRefused(`'${rel}' leads through a symlink`);
        missing.unshift(existing.slice(dirname(existing).length + 1));
        existing = dirname(existing);
      }
    }
  }
  if (abs !== realRoot && !abs.startsWith(realRoot + sep)) {
    throw new PathRefused(`'${rel}' is outside the workspace`);
  }
  const real = relative(realRoot, abs) || '.';
  if (forWrite && (real === '.git' || real.startsWith(`.git${sep}`))) {
    throw new PathRefused(`'${rel}' is inside .git; change the repository with git commands`);
  }
  return { abs, rel: real.split(sep).join('/') };
}

function notFound(rel: string, e: unknown): Error {
  return (e as NodeJS.ErrnoException).code === 'ENOENT'
    ? new PathRefused(`No file or directory '${rel}'.`)
    : (e as Error);
}

async function isDanglingLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}
