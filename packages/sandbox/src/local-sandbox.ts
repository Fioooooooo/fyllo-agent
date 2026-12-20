import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execOnHost } from './exec.js';
import type { SandboxBackend } from './index.js';
import { sandboxPath } from './paths.js';
export interface LocalSandboxOptions {
  root: string;
  path?: string;
}

/** Host execution as the engine user. No isolation. */
export function localSandbox(options: LocalSandboxOptions): SandboxBackend {
  const root = resolve(options.root);
  const PATH = options.path ?? (process.env.PATH as string);
  const lock = keyedLock();
  return {
    acquire({ shortName }) {
      return lock(shortName, async () => {
        const work = join(root, shortName, 'work');
        const HOME = join(root, shortName, 'home');
        await mkdir(work, { recursive: true });
        await mkdir(HOME, { recursive: true });
        return {
          async exec(command, run) {
            return execOnHost(
              command,
              {
                cwd: sandboxPath(work, run.cwd ?? '.'),
                env: { PATH, HOME, LANG: 'C.UTF-8', TERM: 'dumb', ...run.env },
              },
              run,
            );
          },
          async readFile(path) {
            return readFile(sandboxPath(work, path));
          },
          async writeFile(path, data) {
            const file = sandboxPath(work, path);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, data);
          },
        };
      });
    },
    async release({ shortName }, mode) {
      if (mode === 'destroy') await rm(join(root, shortName), { recursive: true, force: true });
    },
  };
}

function keyedLock() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return next;
  };
}
