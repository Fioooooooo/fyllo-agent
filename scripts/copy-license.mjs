// Copies the repository's LICENSE into the current package, so it ships inside the
// published package. Run from a package directory (prepack).
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../LICENSE', import.meta.url));
const target = `${process.cwd()}/LICENSE`;

copyFileSync(source, target);
console.log(`Copied LICENSE to ${target}`);
