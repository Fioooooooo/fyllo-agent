// Run workspace TypeScript sources in plain Node.js, without a build:
//
//   node --import ./scripts/source-hooks.mjs path/to/script.ts
//
// Node strips the types itself. These hooks only resolve what Node can't:
// - `@fyllo-agent/<pkg>` → packages/<pkg>/src/index.ts, `@fyllo-agent/<pkg>/<sub>` → src/<sub>/index.ts;
// - a relative `./x.js` import → `./x.ts` when only the .ts file exists.
// Used by tests that start child processes (the crash test). Development only.
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packages = new URL('../packages/', import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const scoped = /^@fyllo-agent\/([^/]+)(?:\/(.+))?$/.exec(specifier);
    if (scoped) {
      const [, pkg, sub] = scoped;
      const file = sub ? `${pkg}/src/${sub}/index.ts` : `${pkg}/src/index.ts`;
      return { url: new URL(file, packages).href, shortCircuit: true };
    }
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
      const js = new URL(specifier, context.parentURL);
      const ts = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
      if (!existsSync(fileURLToPath(js)) && existsSync(fileURLToPath(ts))) {
        return { url: pathToFileURL(fileURLToPath(ts)).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});
