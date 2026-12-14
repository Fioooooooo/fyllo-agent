// Sets one version in every package's package.json: pnpm set-version 0.0.1-beta
// All @fyllo-agent/* packages share one version number.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('Usage: pnpm set-version <version>, e.g. 0.0.1-beta');
  process.exit(1);
}

const packages = fileURLToPath(new URL('../packages/', import.meta.url));
for (const dir of readdirSync(packages)) {
  const file = `${packages}${dir}/package.json`;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.version = version;
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`${pkg.name} ${version}`);
}
