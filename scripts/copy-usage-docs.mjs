// Copies content/docs/usage into the current package's docs/ folder, so the usage docs
// ship inside the published package. Run from a package directory (prepack).
import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../content/docs/usage/', import.meta.url));
const target = `${process.cwd()}/docs`;

rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
console.log(`Copied usage docs to ${target}`);
