// Check the package rules a machine can test: core has no dependencies, and every package
// under packages/ is on the approved list.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// Only the user adds or removes a package here: a new package is a design change.
const approved = [
  'core',
  'kit-markdown',
  'kit-mcp',
  'kit-skills',
  'runtime-ai-sdk',
  'sandbox-local',
  'source-github',
  'store-sqlite',
  'testing',
  'workspace-git',
];

const packages = readdirSync('packages', { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
assert.deepEqual(packages, approved, 'packages/ must match the approved list in this script');

const core = JSON.parse(readFileSync('packages/core/package.json', 'utf8'));
for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  assert.equal(core[field], undefined, `@fyllo-agent/core must have no ${field}`);
}
console.log(`${packages.length} approved packages; core has no dependencies`);
