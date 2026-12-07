import { describe, expect, test } from 'vitest';
import { blockedBy, DEFAULT_BLOCKED_COMMANDS } from './blocked.js';

const blocked = (command: string) => blockedBy(command, DEFAULT_BLOCKED_COMMANDS);

describe('blockedBy', () => {
  test.each([
    ['git push', 'git push'],
    ['git push origin fyllo/x --force', 'git push'],
    ['git -C sub push', 'git push'],
    ['git -c user.name=x push', 'git push'],
    ['/usr/bin/git push', 'git push'],
    ['npm test && git push', 'git push'],
    ['npm test; ssh host', 'ssh'],
    ['make || scp a host:b', 'scp'],
    ['cat x | ssh host sh', 'ssh'],
    ['sleep 1 & kubectl delete pod x', 'kubectl'],
    ['echo $(aws sts get-caller-identity)', 'aws'],
    ['echo `gcloud auth print-access-token`', 'gcloud'],
    ['(cd infra && terraform apply)', 'terraform'],
    ['AWS_PROFILE=x aws s3 ls', 'aws'],
    ['env -i FOO=1 ssh host', 'ssh'],
    ['sudo kubectl get pods', 'kubectl'],
    ['nohup helm install x', 'helm'],
    ['timeout 10 ssh host', 'ssh'],
    ['sh -c "git push"', 'git push'],
    ["bash -lc 'gh pr create'", 'gh'],
    ['"ssh" host', 'ssh'],
    ['s\\sh host', 'ssh'],
    ['echo ok\ngit push', 'git push'],
  ])('%j is blocked as %j', (command, entry) => {
    expect(blocked(command)).toBe(entry);
  });

  test.each([
    'git status',
    'git commit -m "push the fix"',
    'git log --grep push',
    'npm test',
    'echo ssh',
    'grep -r kubectl docs',
    'cat aws.json',
    'ls ./gh-pages',
    'git fetch origin',
  ])('%j runs', (command) => {
    expect(blocked(command)).toBeUndefined();
  });

  test('an application list replaces the default; entries of one or more words', () => {
    expect(blockedBy('npm publish', ['npm publish'])).toBe('npm publish');
    expect(blockedBy('npm test', ['npm publish'])).toBeUndefined();
    expect(blockedBy('git push', ['npm publish'])).toBeUndefined();
    expect(blockedBy('curl https://x', [...DEFAULT_BLOCKED_COMMANDS, 'curl'])).toBe('curl');
  });
});
