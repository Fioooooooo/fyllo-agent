// Check the repository's Markdown conventions and run the named usage examples from source.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const read = (path) => readFileSync(path, 'utf8');
const files = globSync(['*.md', 'content/**/*.md', 'packages/*/README.md']);
const examples = new Map();
const pages = new Map();
const imports = [];
const usage = 'content/docs/usage/';
for (const file of files) {
  const text = read(file);
  const prose = text.replace(/^```([^\n]*)\n([\s\S]*?)^```$/gm, (_, lang, code) => {
    if (file.startsWith(usage) && lang === 'ts') {
      // All complete files form one example project. Also check public imports in fragments.
      const name = /^\/\/ ((?:[\w-]+\/)*[\w.-]+\.ts)\n/.exec(code)?.[1];
      if (name) {
        assert(!examples.has(name), `${file}: duplicate example ${name}`);
        examples.set(name, code);
      } else {
        for (const [statement] of code.matchAll(
          /^import [^;]+ from ['"]@fyllo-agent\/[^'"]+['"];/gm,
        )) {
          imports.push(statement);
        }
      }
    }
    return '';
  });
  const anchors = new Set();
  for (const [, heading] of prose.matchAll(/^#+ (.+)$/gm)) {
    anchors.add(
      heading
        .toLowerCase()
        .replace(/[^\w -]/g, '')
        .replaceAll(' ', '-'),
    );
  }
  for (const [, name] of prose.matchAll(/<a name="([^"]+)">/g)) anchors.add(name);
  pages.set(file, { prose, anchors });
}

let links = 0;
for (const [file, { prose }] of pages) {
  for (const [, href] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https?:/.test(href)) continue;
    const [path, anchor] = href.split('#');
    const target = path ? join(dirname(file), path) : file;
    if (file.startsWith(usage)) {
      assert(target.startsWith(usage), `${file}: not shipped in core: ${href}`);
    }
    assert(existsSync(target), `${file}: missing target ${href}`);
    if (anchor) assert(pages.get(target)?.anchors.has(anchor), `${file}: missing anchor ${href}`);
    links++;
  }
}

for (const manifest of globSync('packages/*/package.json')) {
  const dir = dirname(manifest);
  const { name, exports } = JSON.parse(read(manifest));
  const ref = `${usage}reference/${dir.slice('packages/'.length)}.md`;
  assert(
    read('README.md').includes(`](${dir}/README.md)`) && pages.has(`${dir}/README.md`),
    `${name}: missing README or link`,
  );
  assert(
    read(`${usage}README.md`).includes(`](${ref.slice(usage.length)})`),
    `${name}: missing API reference link`,
  );
  const reference = [read(ref), ...globSync(`${ref.slice(0, -3)}/*.md`).map(read)].join('\n');
  for (const entry of Object.keys(exports)) {
    // Package entry points use named re-exports or declarations in src/**/index.ts.
    const source = read(join(dir, 'src', entry, 'index.ts'));
    const symbols = Array.from(
      source.matchAll(/^export (?:async )?(?:type|interface|class|function|const) (\w+)/gm),
      (m) => m[1],
    );
    for (const [, group] of source.matchAll(/^export (?:type )?\{([^}]+)\}/gm)) {
      for (const item of group.split(',')) {
        if (item.trim()) symbols.push(item.trim().split(/\s+/).at(-1));
      }
    }
    for (const symbol of symbols) {
      assert(
        new RegExp(`\\b${symbol}\\b`).test(reference),
        `${ref}: missing ${symbol} from ${name}${entry.slice(1)}`,
      );
    }
  }
}

assert(examples.has('first-ticket.test.ts'), 'Missing getting-started test');
console.log(
  `${files.length} Markdown files, ${links} local links, ${examples.size} TypeScript examples`,
);
const project = mkdtempSync('.docs-check-');
try {
  for (const [name, code] of examples) {
    const path = join(project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, code);
  }
  // Keep imports from unrelated snippets in separate scopes.
  for (const [i, statement] of imports.entries()) {
    writeFileSync(join(project, `import-${i}.ts`), statement);
  }
  for (const [pkg, dependency] of [
    ['core', 'zod'],
    ['runtime-ai-sdk', '@ai-sdk/openai-compatible'],
  ]) {
    const path = join(project, 'node_modules', dependency);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(resolve('packages', pkg, 'node_modules', dependency), path, 'dir');
  }
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({
      extends: '../tsconfig.check.json',
      // Doc snippets import names to show them, not to use them.
      compilerOptions: { noUnusedLocals: false, noUnusedParameters: false },
      include: ['**/*.ts'],
    }),
  );
  execFileSync('tsc', ['-p', project], { stdio: 'inherit' });
  writeFileSync(
    join(project, 'vitest.config.ts'),
    `
    import workspace from '../vitest.config.ts';
    export default { ...workspace, test: { include: ['**/*.test.ts'] } };
  `,
  );
  execFileSync('vitest', ['run', '--root', project], { stdio: 'inherit' });
} finally {
  rmSync(project, { recursive: true, force: true });
}
