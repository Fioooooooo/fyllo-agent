import type { GitHubSource } from '../../src/index.js';

// The scenario chooses a single PR target. Only workspace_git can push.
export function pullRequestTools(
  github: GitHubSource,
  alias: string,
  url: string,
  base: string,
  repo: string,
) {
  return github.tools({
    workspace: {
      repositoryName(name = alias) {
        if (name !== alias) throw new Error('Unknown repository');
        return name;
      },
      async checkout(ticket) {
        return { url, base, branch: `fyllo/${ticket.shortName}` };
      },
    },
    repoOf: (target) => (target === url ? repo : undefined),
  });
}
