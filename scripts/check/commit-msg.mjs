// The commit-msg hook: the first line is `<type>(<scope>): <subject>` (Conventional Commits).
// The scope is optional: a folder under packages/, `repo`, or, with `docs` only, a doc folder.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const types = ['feat', 'fix', 'refactor', 'docs', 'test', 'chore'];
const packages = readdirSync('packages', { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const docScopes = ['design', 'usage', 'guidelines'];

const lines = readFileSync(process.argv[2], 'utf8')
  .split('\n')
  .filter((line) => !line.startsWith('#'));
const header = lines[0];
const match = /^(\w+)(?:\(([\w-]+)\))?: (\S.*)$/.exec(header);
assert.ok(match, `commit message: '${header}' is not '<type>(<scope>): <subject>'`);
const [, type, scope, subject] = match;
assert.ok(types.includes(type), `commit message: type '${type}' is not one of ${types.join(', ')}`);
if (scope !== undefined) {
  const scopes = [...packages, 'repo', ...(type === 'docs' ? docScopes : [])];
  assert.ok(
    scopes.includes(scope),
    `commit message: scope '${scope}' with type '${type}' is not one of ${scopes.join(', ')}`,
  );
}
assert.ok(header.length <= 72, `commit message: the first line is longer than 72 characters`);
assert.ok(!subject.endsWith('.'), 'commit message: the subject ends with a period');
assert.ok(!lines[1], 'commit message: the second line must be empty');
