// Packs every @fyllo-agent package into one folder, for applications that install Fyllo from
// tarballs instead of a registry: `pnpm pack:vendor <dir> [--allow-dirty]`.
// See docs/usage/installing-a-build.md.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'allow-dirty': { type: 'boolean', default: false } },
});
if (positionals.length !== 1) fail('usage: pnpm pack:vendor <dir> [--allow-dirty]');
// pnpm runs scripts from the repository root; resolve against where the user typed the command.
const dest = resolve(process.env.INIT_CWD ?? process.cwd(), positionals[0]);

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const dirty = git('status', '--porcelain') !== '';
if (dirty && !values['allow-dirty']) {
  fail(
    'the Fyllo checkout has uncommitted changes: commit them, so the build matches a commit, ' +
      'or pass --allow-dirty for a throwaway build',
  );
}
const commit = git('rev-parse', 'HEAD');
const committedAt = git('show', '-s', '--format=%cI', 'HEAD');

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
// A clean build: stale files from removed sources must not reach the tarballs.
run('pnpm', ['clean']);
run('pnpm', ['build']);

mkdirSync(dest, { recursive: true });
for (const file of readdirSync(dest)) {
  if (/^fyllo-agent-.*\.tgz$/.test(file) || file === 'fyllo-build.json') {
    rmSync(join(dest, file));
  }
}
run('pnpm', ['-r', '--filter', './packages/*', 'pack', '--pack-destination', dest]);

const packages = readdirSync(join(root, 'packages')).map((dir) => {
  const pkg = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  const file = `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`;
  return { name: pkg.name, version: pkg.version, file };
});
const tarballs = new Set(readdirSync(dest));
const missing = packages.filter((p) => !tarballs.has(p.file));
if (missing.length > 0) fail(`not packed: ${missing.map((p) => p.file).join(', ')}`);

const build = { commit, committedAt, dirty, packages };
writeFileSync(join(dest, 'fyllo-build.json'), `${JSON.stringify(build, null, 2)}\n`);
console.log(
  `\nPacked ${packages.length} packages of Fyllo ${commit.slice(0, 7)}${dirty ? ' (dirty)' : ''} into ${dest}`,
);

function fail(message) {
  console.error(message);
  process.exit(2);
}
