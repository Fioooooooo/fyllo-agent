import { join } from 'node:path';
import type { TicketInfo } from '@fyllo-agent/core';
import { withSandbox } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { type GitWorkspaceOptions, gitWorkspace } from '../../src/git-workspace.js';

export function localGit(options: GitWorkspaceOptions) {
  const root = join(options.root, 'sandboxes');
  const git = gitWorkspace(options);
  const backend = localSandbox({ root });
  const provider = withSandbox(backend, git, { kind: 'git' });
  return {
    ...provider,
    branchName: git.branchName,
    checkout: git.checkout,
    path: (ticket: TicketInfo) => join(root, ticket.shortName, 'work', 'remote'),
    async push(ticket: TicketInfo, { signal }: { signal: AbortSignal }) {
      const sandbox = await backend.acquire(ticket, signal);
      return git.push(ticket, { sandbox, signal, repository: 'remote' });
    },
  };
}
