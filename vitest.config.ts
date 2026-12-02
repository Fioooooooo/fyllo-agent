import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests import workspace packages from source, so no build is needed first.
const packagesDir = new URL('./packages/', import.meta.url);
const alias = Object.fromEntries(
  readdirSync(packagesDir).map((dir) => [
    `@fyllo-agent/${dir}`,
    fileURLToPath(new URL(`${dir}/src/index.ts`, packagesDir)),
  ]),
);

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/src/**/*.test.ts'],
  },
});
