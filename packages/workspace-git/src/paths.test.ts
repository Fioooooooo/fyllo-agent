import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { tempDir } from './__tests__/repos.js';
import { locate, openInside, PathRefused } from './paths.js';
import { quote } from './tools.js';

let dir: string;
let root: string;
let outside: string;

beforeEach(() => {
  dir = tempDir('paths');
  root = join(dir, 'checkout');
  outside = join(dir, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'src/a.txt'), 'inside');
  writeFileSync(join(outside, 'a.txt'), 'host file');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What a command running at the same moment could do: swap `src` for a symlink out. */
function swapSrcForLink() {
  renameSync(join(root, 'src'), join(root, 'src-real'));
  symlinkSync(outside, join(root, 'src'));
}

describe.skipIf(process.platform !== 'linux')(
  'openInside, after a swap between check and open',
  () => {
    test('reading is refused', async () => {
      const at = await locate(root, 'src/a.txt');
      swapSrcForLink();
      await expect(openInside(at, 'read')).rejects.toBeInstanceOf(PathRefused);
    });

    test('editing an existing file is refused, and the host file is untouched', async () => {
      const at = await locate(root, 'src/a.txt', true);
      swapSrcForLink();
      await expect(openInside(at, 'edit')).rejects.toThrow(/outside the workspace/);
      expect(readFileSync(join(outside, 'a.txt'), 'utf8')).toBe('host file');
    });

    test('a new file created outside is refused and removed again', async () => {
      const at = await locate(root, 'src/new.txt', true);
      swapSrcForLink();
      await expect(openInside(at, 'write')).rejects.toThrow(/outside the workspace/);
      expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    });

    test('the file itself swapped for a symlink is refused', async () => {
      const at = await locate(root, 'src/a.txt');
      rmSync(join(root, 'src/a.txt'));
      symlinkSync(join(outside, 'a.txt'), join(root, 'src/a.txt'));
      await expect(openInside(at, 'read')).rejects.toThrow(/is a symlink/);
    });

    test('without a swap, files open as usual', async () => {
      const file = await openInside(await locate(root, 'src/a.txt'), 'read');
      expect(await file.readFile('utf8').finally(() => file.close())).toBe('inside');
    });
  },
);

test('quote: any word reaches sh unchanged', () => {
  for (const word of ["it's", '$(rm -rf /)', '`x`', 'a b\nc', '"\\', "''", '']) {
    const out = execFileSync('/bin/sh', ['-c', `printf %s ${quote(word)}`], { encoding: 'utf8' });
    expect(out).toBe(word);
  }
});
