# `@fyllo-agent/workspace-git` reference

A `WorkspaceProvider` (kind `git`) that gives each ticket its own checkout of a repository, on its own branch, with tools to read, search, edit files and run commands. No third-party dependencies; it runs the `git` and `grep` programs, which must be on the host's `PATH`.

```bash
pnpm add @fyllo-agent/core @fyllo-agent/workspace-git
```

Requires Node.js 22.13 or later and git 2.30 or later, on Linux or macOS.

> **Commands run on the host, as the engine's user.** There is no container. Read [Isolation](#isolation) before you use it.

## `gitWorkspace(options): GitWorkspace`

```ts
import { createFramework, definePlaybook } from '@fyllo-agent/core';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/shop.git',
  credentials: (url) => github.gitCredentials(url),   // from @fyllo-agent/source-github
});

const bugfix = definePlaybook({ /* … */ workspace: 'git' });   // brings the workspace_* tools

const fyllo = createFramework({ /* store, runtime, sources, gate */ playbooks: [bugfix], workspaces: [git] });
```

| Option | Default | Meaning |
|---|---|---|
| `root` | required | A directory on the host for the mirrors and checkouts. Created when missing. Keep it out of any directory a web server or another user can read. |
| `repository` | required | The repository every ticket works on: a URL, or `{ url, base }`. `url` is a clone URL **without credentials** (a URL with a password is refused) or a local path. `base` is the branch, tag or commit the work starts from; default: the repository's default branch. |
| `credentials(url)` | none | Credentials for fetching and pushing `url` on the host: `{ username, password }` (for a GitHub token: username `x-access-token`, the token as password), or `undefined`. With `@fyllo-agent/source-github`, pass `github.gitCredentials`. Called for every fetch and push, so a short-lived token is fresh. Without it, git uses the host's own configuration (SSH keys, credential helpers). |
| `blockedCommands` | `DEFAULT_BLOCKED_COMMANDS` | Commands `workspace_exec` refuses. Replaces the default; to add to it: `[...DEFAULT_BLOCKED_COMMANDS, 'curl']`. |
| `log` | silent | A `Logger`. |

The ticket's branch is `fyllo/<ticket short name>`, e.g. `fyllo/bugfix-null-pointer-on-login-7k2qpx`. The worker's commits use the identity `Fyllo <fyllo@localhost>`. Tell the worker how to install, run and test the project in the playbook's `instructions`.

`GitWorkspace` is a `WorkspaceProvider` with more methods, for host-side tools and tests: `checkoutPath(ticket)` (the checkout's directory), `branchName(ticket)`, `checkout(ticket)` and `push(ticket, { signal })` (see [Pushing](#pushing)).

### What `prepare` does

For a ticket's first `prepare`:

1. **The mirror.** A bare repository per URL under `<root>/mirrors/`, with the repository's branches and tags. Created when missing, then fetched (`git fetch --prune`). Credentials from `credentials(url)` reach git through `GIT_ASKPASS` for that one command; they are never written to a file, a configuration or a URL.
2. **The base.** `base`, or the repository's default branch (asked from the remote). A base the repository lacks is a `PermanentError`: the ticket shows as blocked.
3. **The checkout.** A clone of the mirror at `<root>/tickets/<short name>/repo` (local and hardlinked, so it is quick and small), on the branch `fyllo/<short name>`, from the base. If the repository already has that branch (it was pushed before, and the ticket is resumed), the checkout continues it. `origin` is the repository's URL, so `origin/main` and `git diff origin/main` work.
4. **The home.** `<root>/tickets/<short name>/home`, the `HOME` of the ticket's commands, with a `.gitconfig` holding the commit identity.

Everything is built in a temporary directory and renamed when complete, so a crash leaves no half-made checkout; the next `prepare` removes the leftovers and starts again. Later calls for the same ticket (every launch, after a restart, after `keep`) return the existing checkout with its changes and don't fetch.

The handle: `id` `git-<short name>`, `cwd` the checkout, `env` `{}`, and a `describe` for the worker's prompt that names the repository, the branch, the base and the tools.

### What `release` does

- `destroy` (outcomes `done`, `dropped`, `closed`): removes the checkout and its home. The mirror stays for the next ticket.
- `keep` (`failed`, `stopped`): keeps the checkout, commits included, for a person to look at: `git -C <root>/tickets/<short name>/repo log`. Delete it yourself when done.

### Pushing

```ts
const result = await git.push(ticket, { signal });
// { url, branch: 'fyllo/<short name>', commit, created: boolean, upToDate: boolean }
const made = await git.checkout(ticket);
// { url, base, baseCommit, branch, startedFrom: 'base' | 'branch' } | undefined
```

`push` sends the ticket's own branch to the repository, host-side:

1. In the mirror: a fetch of the branch from the checkout into `refs/fyllo/push/<short name>`, with `transfer.fsckObjects`.
2. `git push origin refs/fyllo/push/<short name>:refs/heads/<branch>` from the mirror, with `credentials(url)`. No git command with credentials runs inside the checkout. **Fast-forward only**: it never overwrites commits a person pushed to the branch. On success the mirror's branch follows, so a resumed ticket continues from what was pushed.

Only the ticket's branch is pushed: other branches and tags in the checkout stay there. It runs under the ticket's lock, so a `release` waits for it. Failures the worker can act on throw `GitPushError` with a `code`:

| `code` | When |
|---|---|
| `no_checkout` | The ticket has no checkout (never prepared, or destroyed). |
| `nothing_to_push` | The branch has no commits beyond the base. |
| `not_fast_forward` | The remote branch has commits the ticket's branch doesn't, or the worker rewrote history. |
| `fetch` | The branch couldn't be read from the checkout (it is gone, or the checkout's `.git` is broken). |
| `rejected` | The repository refused the push for another reason: a protected branch, a server hook. |

Anything else (network, authentication) throws as it is. The GitHub tools of `@fyllo-agent/source-github` call `push` for you.

## The tools

Every worker on a playbook with `workspace: 'git'` gets these, next to its playbook's `tools`. They act on the calling ticket's checkout. Paths are relative to it.

| Tool | Risk | Arguments | What it does |
|---|---|---|---|
| `workspace_list_files` | `read` | `dir?` | Lists files recursively, at most 1,000. Names `.git` and `node_modules` without listing them; shows symlinks as `path -> target` without following them. |
| `workspace_read_file` | `read` | `path` | A text file, up to 1,000,000 bytes. A directory, a binary or a bigger file is a tool error. |
| `workspace_search` | `read` | `pattern`, `dir?`, `glob?`, `ignoreCase?` | `grep -rnIE` (GNU grep): an extended regular expression over the text files, `path:line:text`, at most 200 lines. Skips `.git` and `node_modules`; doesn't follow symlinks. |
| `workspace_write_file` | `draft` | `path`, `content` | Creates or replaces a file; creates missing directories. |
| `workspace_edit_file` | `draft` | `path`, `oldText`, `newText`, `all?` | Replaces `oldText`, which must occur exactly once (or every occurrence with `all: true`). The text is literal: no patterns, no `$&`. |
| `workspace_exec` | `draft` | `command`, `timeoutSeconds?` | Runs `sh -c command` in the checkout. See below. |

**Paths stay inside the checkout.** An absolute path or one with `..` is an invalid argument. Then the real location is checked, symlinks resolved: a path that really lies outside the checkout is refused, so a symlink a command created can't reach the host's files. The file tools never write inside `.git` (git commands can). And because a command could swap a directory for a symlink right after that check, the file tools open the file without following a symlink and check where the opened file really is (on Linux), so the race can't reach the host's files either.

### `workspace_exec`

- **Time limit:** 120 s, or `timeoutSeconds` (at most 600). At the limit, or when the worker's turn is interrupted, the command's whole process group gets `SIGTERM`, then `SIGKILL` 2 s later, and the result is a tool error.
- **Background processes** stop when the command ends: start a server and use it in one command.
- **Result:** `Exit code <n> after <s> s.`, then the output (stdout and stderr together). A non-zero exit code is not a tool error: a failing test is information. Output over 3,000 characters comes as its last 3,000 characters first (where errors and test summaries are, inside what the model sees inline), then the whole output; beyond 200,000 characters the middle is cut. `data` holds `exitCode`, `signal`, `durationMs`, `stopped` (`'timeout'`, `'aborted'` or `null`) and `outputChars`.
- **Environment:** a clean one, never the engine's (which holds your secrets): the host's `PATH`, `LANG=C.UTF-8`, `TERM=dumb`, `HOME` (the ticket's home), `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`.
- **Blocked commands** are refused before anything runs, as a tool error. `DEFAULT_BLOCKED_COMMANDS`: `git push`, `ssh`, `scp`, `sftp`, `kubectl`, `helm`, `gh`, `aws`, `gcloud`, `gsutil`, `az`, `doctl`, `terraform`.

## `blockedBy(command, blocked): string | undefined`

The entry of `blocked` that a command line runs, as `workspace_exec` checks it. It splits the line at `;`, `&&`, `||`, `|`, `&`, newlines, `$(`, backticks and parentheses, drops quotes, skips variable assignments and wrappers (`env`, `sudo`, `nohup`, `timeout`, `xargs`, …), looks into `sh -c '…'`, and compares the command's name (`/usr/bin/ssh` is `ssh`). An entry of several words needs them as the first words after the command's options: `git -C dir push` is `git push`; `git commit -m "push"` is not.

**This stops mistakes, not an adversary.** A determined command gets around any such check (`$(printf gi)t push`). The workspace has no credentials, but a command runs on the host as the engine's user; see [Isolation](#isolation).

## Isolation

A command runs **on the host, as the engine's user**. The clean environment keeps the engine's secrets out of its variables, but the command can still read any file that user can: `~/.ssh`, other tickets' checkouts, the engine's configuration, and the network the host can reach. SSH uses the user's keys whatever `HOME` says. So run the engine:

- in tests (this package's own tests run this way), or
- as a dedicated user, on a machine that holds nothing you'd mind the model reading or reaching.

## Constants

`EXEC_DEFAULT_TIMEOUT_S` (120), `EXEC_MAX_TIMEOUT_S` (600), `EXEC_TAIL_CHARS` (3,000), `EXEC_OUTPUT_MAX` (200,000), `DEFAULT_BLOCKED_COMMANDS`. Types: `GitWorkspaceOptions`, `GitWorkspace`, `GitRepository`, `GitCredentials`, `GitCheckoutInfo`, `GitPushResult`, `GitPushErrorCode`.

## Testing

`gitWorkspace` works against a local bare repository, so your tests need no network:

```ts
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const dir = mkdtempSync(join(tmpdir(), 'app-test-'));
execFileSync('git', ['clone', '--bare', '--quiet', process.cwd(), join(dir, 'remote.git')]);   // or a small seeded repository
const git = gitWorkspace({ root: join(dir, 'root'), repository: join(dir, 'remote.git') });
```

Run it in a scenario with a scripted model (see [Testing your application](../testing.md)); the tools work on real files. For tests that don't need git, `fakeWorkspace()` from `@fyllo-agent/testing` has in-memory files and the same names for its file tools.
