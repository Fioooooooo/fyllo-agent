import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SandboxBackend } from '@fyllo-agent/core/spi';
import { execOnHost } from './exec.js';
export interface LocalSandboxOptions {
  root: string;
  path?: string;
}

/** Host execution as the engine user. No isolation. */
export function localSandbox(options: LocalSandboxOptions): SandboxBackend {
  const root = resolve(options.root);
  const PATH = options.path ?? (process.env.PATH as string);
  return {
    async acquire({ shortName }) {
      const work = join(root, shortName, 'work');
      const HOME = join(root, shortName, 'home');
      await mkdir(work, { recursive: true });
      await mkdir(HOME, { recursive: true });
      return {
        async exec(command, run) {
          return execOnHost(
            command,
            {
              cwd: join(work, run.cwd ?? '.'),
              env: { PATH, HOME, LANG: 'C.UTF-8', TERM: 'dumb', ...run.env },
            },
            run,
          );
        },
        async readFile(path) {
          return readFile(join(work, path));
        },
        async writeFile(path, data) {
          const file = join(work, path);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, data);
        },
      };
    },
    async release({ shortName }, mode) {
      if (mode === 'destroy') await rm(join(root, shortName), { recursive: true, force: true });
    },
  };
}
