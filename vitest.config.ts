import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests import workspace packages from source, so no build is needed first.
// `@fyllo-agent/<pkg>` → src/index.ts; `@fyllo-agent/<pkg>/<sub>` → src/<sub>/index.ts.
const packagesDir = new URL('./packages/', import.meta.url);
const alias = readdirSync(packagesDir).flatMap((dir) => [
  {
    find: new RegExp(`^@fyllo-agent/${dir}$`),
    replacement: fileURLToPath(new URL(`${dir}/src/index.ts`, packagesDir)),
  },
  {
    find: new RegExp(`^@fyllo-agent/${dir}/(.+)$`),
    replacement: `${fileURLToPath(new URL(`${dir}/src/`, packagesDir))}$1/index.ts`,
  },
]);

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
  },
});
