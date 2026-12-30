# @fyllo-agent/workspace-git

`gitWorkspace(options)` returns a [SandboxedWorkspace](core/workspace.md#sandbox). The application selects the repositories. The Worker decides which to clone, when and where. Git transfers objects directly between the Sandbox and the Git server.

## On-demand checkouts

Install `@fyllo-agent/workspace-git` and a backend. This example uses [localSandbox](sandbox-local.md) for trusted code and public repositories.

```ts
import { withSandbox } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';
import { gitWorkspace, type GitPlan } from '@fyllo-agent/workspace-git';

const plan: GitPlan = {
  repositories: {
    app: { url: 'https://git.example.com/app.git' },
    lib: { url: 'https://git.example.com/lib.git', depth: 10 },
  },
};
const git = gitWorkspace({ resolve: () => plan });
const provider = withSandbox(localSandbox({ root: './sandboxes' }), git, { kind: 'git' });
```

Pass `workspaces: [provider]` to `createFyllo`. Give the Playbook `workspace: 'git'`. Both tools come with the Workspace. Put instructions about which branches to use, whether to push and how to open a pull request in the Playbook.

```ts
import type { TicketInfo } from '@fyllo-agent/core';
import type { SandboxedWorkspace } from '@fyllo-agent/core/spi';

export type GitCredentials =
  | { type: 'https'; username: string; password: string }
  | { type: 'ssh'; privateKeyPath: string };

export interface GitRepository {
  url: string;
  depth?: number;
  credentials?: GitCredentials;
}

export interface GitPlan {
  repositories: Readonly<Record<string, GitRepository>>;
}

export interface GitWorkspaceOptions {
  resolve(ticket: TicketInfo, ctx: { signal: AbortSignal }): GitPlan | Promise<GitPlan>;
}

export declare function gitWorkspace(options: GitWorkspaceOptions): SandboxedWorkspace;
```

Return at least one repository. Keys are aliases and default directory names. Use a URL without passwords or tokens. `depth` is a positive integer, default `1`, for the initial clone only. Fetches do not reapply this limit: doing so could hide the parents of a local commit. Fetching a branch with little shared history can download more than `depth` commits. `resolve` runs at each preparation and on each `workspace_git` invocation. Use its signal for lookups. The Workspace does not cache the plan or credentials.

## Preparation and release

`prepare` creates or reuses `repos/` without contacting Git. The handle has `id: ticket.id`, `cwd: 'repos'` and `env: {}`. Its description lists the aliases and tools. Repeated preparation preserves branches, the index, edits and new files. A fresh Sandbox starts empty: inspect the directory before cloning. Configuration errors raise `PermanentError`; temporary preparation failures follow the engine's retry policy. If the resolver or Sandbox throws during preparation, the host can inspect `cause`. Keep it out of logs and tool results.

One Workspace instance serializes preparation, both tools and release per Ticket, including credential cleanup. Different Tickets can run in parallel. A cancelled waiter leaves the queue. Release waits for active work. The backend keeps the Sandbox on `failed` or `stopped` and destroys it on `done`, `dropped` or `closed`.

## The tools

### `workspace_git`

| Action | Risk | Branch | Effect |
|---|---|---|---|
| `clone` | `read` | `from.branch` optional | Shallow clone of one branch, defaulting to the remote default branch. No tags. |
| `fetch` | `read` | `from.branch` required | Update `origin/<branch>` from the configured remote. Leave HEAD, local branches, the index and files alone. |
| `switch` | `draft` | `to.branch` required | Switch to the local branch, or create one from its remote-tracking ref. Fetch that branch only if both refs are absent. |
| `push` | `draft` | `to.branch` required | Ordinary push of `HEAD` to the named remote branch. No automatic commit, merge or force. |

Each action accepts `repository` (alias; optional only with one repository) and `dir` (defaults to the alias when absent or empty). Both names must be single POSIX path segments other than `.` or `..`. Use literal branch names, not tags, commits or shortcuts like `@{-1}`. Extra arguments are invalid.

```ts
workspace_git({ action: 'clone', repository: 'app' });
workspace_git({ action: 'clone', repository: 'app', dir: 'second', from: { branch: 'release/1' } });
workspace_git({ action: 'switch', repository: 'app', dir: 'second', to: { branch: 'main' } });
workspace_exec({ cwd: 'app', command: 'git status --short' });
workspace_git({ action: 'push', repository: 'app', to: { branch: 'fix/app' } });
```

Clones are independent. The destination must be absent or an empty directory, not a symlink. Git downloads into a temporary directory under `.fyllo/`. After credential cleanup the Workspace verifies a branch with a commit, checks out files, checks the destination again and moves the directory into place.

Fetch, switch and push check the worktree root and its local `remote.origin.url` against the selected URL. Switching does not update an existing branch. Git keeps nonconflicting edits and refuses to overwrite conflicting ones. Push excludes staged and unstaged changes. It reports a new branch, an update, an unchanged branch or Git's refusal. If interrupted with an unknown result, check the remote before retrying.

If a push is rejected because someone else updated the branch, fetch that branch and inspect the difference before deciding how to integrate it. Fetch does not merge, rebase or switch branches.

```ts
workspace_git({ action: 'fetch', repository: 'app', from: { branch: 'fix/app' } });
workspace_exec({ cwd: 'app', command: 'git log --oneline --left-right HEAD...origin/fix/app' });
```

### `workspace_exec`

```ts
workspace_exec({ command: 'ls -la' });
workspace_exec({ cwd: 'app/src', command: 'git grep -n TODO | head' });
workspace_exec({ cwd: 'app', command: 'pnpm test', timeoutMs: 300000 });
```

Risk: `draft`. Each invocation runs a fresh `/bin/sh -c` with a non-empty `command`. `cwd` is relative to `repos/`, including subdirectories. Shell state does not carry over. Use this tool for files, search, tests and local commits. Set the Git author and committer in the Sandbox or on the commit command. A normal nonzero exit is information, not a tool error.

Both tools use a 120000 ms limit per command. Shell calls accept an integer `timeoutMs` from `1` to `2147483647`. Results include the outcome and merged output, with a notice at the start if the backend truncated it. For results longer than 4,000 characters the model sees the first and last 2,000 and a `read` pointer to the stored output in order. Cancellation, timeout, termination by signal and failed Git operations are tool errors.

## Credentials

Choose a backend with [per-operation credentials](core/workspace.md#credentials-for-one-operation). For example, enable HTTPS on [E2B](sandbox-e2b.md#credentials):

```ts
import { withSandbox } from '@fyllo-agent/core';
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const backend = e2bSandbox({
  apiKey: process.env.E2B_API_KEY!, template: 'base', credentials: ['https'],
});
const provider = withSandbox(backend, gitWorkspace({
  resolve: () => ({
    repositories: {
      app: {
        url: 'https://git.example.com/app.git',
        credentials: { type: 'https', username: 'alice', password: process.env.GIT_PASSWORD! },
      },
    },
  }),
}), { kind: 'git' });
```

For HTTPS, use a non-secret username and put the secret in `password`. Git diagnostics mask the password and encoded credentials, not standalone usernames.

Only clone, fetch and push request the selected repository's credentials. With no credentials the command runs directly. A missing or disabled binding fails before the authenticated command starts. The backend supplies an HTTPS authorization value or an SSH identity file for that command alone. An SSH `privateKeyPath` is on the application host. The backend reads it. The Workspace waits for cleanup and reports a failed cleanup separately from the Git outcome. Check the Sandbox before reusing it after a cleanup failure.

## Isolation

The Sandbox needs Git, `/bin/sh`, POSIX file utilities and network access to the remote. SSH also needs a client and trusted host keys. `localSandbox` has no credential binding and runs as the engine user. Use it only with trusted code.

`workspace_git` accepts any valid target branch, including `main`. The application chooses the branch policy. Playbook instructions are guidance, not enforcement. Wrapping the Workspace tools can block direct calls only: the shell never requests a binding, but can still change Git hooks and configuration.

Directory checks and serialization are not isolation. Other processes may use HTTPS placeholders during a binding, and can copy temporary SSH keys. Choose an account whose full access is safe for the Sandbox. Isolate it from production and use Git server permissions and protected branches. Treat push as `draft` only where it cannot directly change production.
