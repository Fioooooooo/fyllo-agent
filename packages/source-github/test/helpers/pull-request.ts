import type { GitHubSource } from '../../src/index.js';

// The scenario chooses a single PR target. Only workspace_git can push.
export function pullRequestTools(github: GitHubSource, alias: string, base: string, repo: string) {
  return github.tools({
    target(ticket, repository = alias) {
      if (repository !== alias) throw new Error('Unknown repository');
      return { repo, base, branch: `fyllo/${ticket.shortName}` };
    },
  });
}
