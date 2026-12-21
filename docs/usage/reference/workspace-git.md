# @fyllo-agent/workspace-git

Install `@fyllo-agent/workspace-git` and a Sandbox backend such as [`@fyllo-agent/sandbox-local`](sandbox-local.md). Git manages repositories. The backend manages where commands run.

```ts
import { gitWorkspace } from '@fyllo-agent/workspace-git';
import { withSandbox } from '@fyllo-agent/core';
import { localSandbox } from '@fyllo-agent/sandbox-local';

const git = gitWorkspace({ root: './git', repository: 'https://github.com/acme/shop.git' });
const provider = withSandbox(localSandbox({ root: './sandboxes' }), git, { kind: 'git' });
```

Pass `workspaces: [provider]` to `createFramework`, `workspace: 'git'` to the Playbook and the inner `git` to [GitHub tools](source-github.md). For authenticated access pass `credentials: github.gitCredentials` to `gitWorkspace`. The optional `log` receives push information.

## On-demand checkouts

```ts
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  root: './git',
  repositories: {
    orders: { url: 'https://github.com/acme/orders.git', about: 'Order state' },
    payments: { url: 'https://github.com/acme/payments.git', base: 'main' },
  },
  checkout: ['orders'],
});
```

Use exactly one of `repository` and a nonempty `repositories` allowlist. Names match `^[a-z0-9][a-z0-9._-]{0,63}$`. The shorthand derives its name from the URL's last component without `.git`, lowercases, replaces unsupported characters with hyphens and strips leading non-alphanumerics (empty becomes `repo`). It checks out that repository at prepare. With `repositories` only names in `checkout` are eager (default none).

The working directory is the checkout only for one allowed, eager repository. Otherwise paths stay relative to the Sandbox root, even after acquisition. Tool calls may omit `repository` only for a single allowed repository, regardless of how many are checked out.

`git.repositories` is the normalized allowlist. `git.repositoryName(name)` throws `GitRepositoryError` with code `unknown_repository` or `repository_required`. `await git.checkouts(ticket)` returns all host records by name. Each `GitCheckoutInfo` has `repository, path, url, base, baseCommit, branch, startedFrom` and `state` (`acquiring`, `ready` or `lost`).

## Preparation and release

**`@fyllo-agent/workspace-git`** implements `SandboxedWorkspace`. Use `withSandbox(backend, git, { kind: 'git' })`. The host keeps a bare mirror per URL, temporary bundles and atomic `records/<shortName>.json` files. A checkout lives in `<name>/` in the Sandbox on `fyllo/<shortName>`. Its base defaults to the remote default branch. It continues a pushed Ticket branch if available. Branch bases have `origin/<base>`, tags retain their tag and commits need no extra ref.

The host records acquisition intent before transferring a full Git bundle. The Workspace stages under `.fyllo/` with a matching acquisition ID in `.git/fyllo-checkout.json`. It verifies ownership before and after the move, and only marks a verified checkout ready. It never removes an unidentified directory. The handle supplies Git author and committer identity and disables interactive authentication and system Git configuration.

`push(ticket, { repository, sandbox, signal })` verifies ownership and sends a full branch bundle to the host. The mirror fetches it into `refs/fyllo/push/<shortName>` and pushes only the Ticket branch, fast-forward only. Full checkout and push bundles cost memory, disk and CPU proportional to repository history. An incremental push bundle excluding the starting commit is the first planned optimization, not implemented. Credentials come from `credentials(url)` for each fetch and push through host-side `GIT_ASKPASS`, never the checkout. Destroy removes the record, temporary files and private push refs, leaving mirrors in place. The backend owns the Sandbox contents.

`repository` accepts a URL or `{ url, base? }`. For the example the handle has `id: 'git-<shortName>'` and `cwd: 'shop'`, so tools use `src/app.js`, not `shop/src/app.js`. Local files live under `./sandboxes/<shortName>/work/shop/`. Release with `keep` preserves the work.

## Pushing

Resolve the name with `git.repositoryName(undefined)` for a single repository. `git.branchName(ticket)` gives the branch. `await git.checkout(ticket, repository)` returns the host record or `undefined`, not a filesystem probe. Call `await git.push(ticket, { repository, sandbox, signal })` with the Sandbox from the tool context. The result has `repository, url, branch, commit, created, upToDate`. Errors a Worker can act on are `GitPushError`:

| Code | Meaning |
|---|---|
| `no_checkout` | The ticket has no checkout (never prepared, or destroyed). |
| `nothing_to_push` | The branch has no commits beyond the base. |
| `not_fast_forward` | The remote branch has commits the ticket's branch doesn't, or the worker rewrote history. |
| `fetch` | The branch couldn't be read from the checkout (it is gone, or the checkout's `.git` is broken). |
| `rejected` | The repository refused the push for another reason: a protected branch, a server hook. |

Anything else (network, authentication) throws as it is. The GitHub tools of `@fyllo-agent/source-github` call `push` for you.

## The tools

Every worker on a playbook with `workspace: 'git'` gets these, next to its playbook's `tools`. They use the handle's working directory. For example, read `orders/README.md` or run `workspace_exec({ cwd: 'orders', command: 'git status' })`.

| Tool | Risk | Arguments | What it does |
|---|---|---|---|
| `workspace_acquire` | `read` | `repository?` | Check out an allowed repository, or reuse its verified checkout. |
| `workspace_repositories` | `read` | none | List allowed repositories and verify recorded checkouts without changing them. |
| `workspace_read_file` | `read` | `path` | The file's text. |
| `workspace_search` | `read` | `pattern`, `dir?`, `glob?`, `ignoreCase?` | `grep -rnIE` (GNU grep): an extended regular expression over the text files, `path:line:text`. Skips `.git`, `.fyllo` and `node_modules`. |
| `workspace_write_file` | `draft` | `path`, `content` | Creates or replaces a file; creates missing directories. |
| `workspace_edit_file` | `draft` | `path`, `oldText`, `newText`, `all?` | Replaces `oldText`, which must occur exactly once (or every occurrence with `all: true`). The text is literal: no patterns, no `$&`. |
| `workspace_exec` | `draft` | `command`, `timeoutSeconds?`, `cwd?` | Runs `sh -c command` relative to the handle's working directory. See below. |

Paths are relative to the handle's working directory. A missing file is a tool error with the system's message.

### `workspace_exec`

- **Time limit:** 120 s, or `timeoutSeconds` (at most 600). At the limit, or when the worker's turn is interrupted, the command's whole process group gets `SIGTERM`, then `SIGKILL` 2 s later, and the result is a tool error.
- **Background processes** stop when the command ends: start a server and use it in one command.
- **Result:** `Exit code <n> after <s> s.`, then the output (stdout and stderr together). A non-zero exit code is not a tool error: a failing test is information. Output over 3,000 characters comes as its last 3,000 characters first (where errors and test summaries are, inside what the model sees inline), then the whole output; beyond 200,000 characters the middle is cut. `data` holds `exitCode`, `signal`, `durationMs`, `stopped` (`'timeout'`, `'aborted'` or `null`) and `outputChars`.
- **Environment:** a clean one, never the engine's (which holds your secrets): the host's `PATH`, `LANG=C.UTF-8`, `TERM=dumb`, `HOME` (the ticket's home), `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`.

## Isolation

With `localSandbox` a command runs **on the host, as the engine's user**. The clean environment keeps the engine's secrets out of its variables, but the command can still read any file that user can: `~/.ssh`, other tickets' checkouts, the engine's configuration, and the network the host can reach. SSH uses the user's keys whatever `HOME` says. So run the engine:

- in tests (this package's own tests run this way), or
- as a dedicated user, on a machine that holds nothing you'd mind the model reading or reaching.

## Constants

`EXEC_DEFAULT_TIMEOUT_S` (120), `EXEC_MAX_TIMEOUT_S` (600), `EXEC_TAIL_CHARS` (3,000), `SANDBOX_OUTPUT_MAX` (200,000, from `@fyllo-agent/sandbox-local`). Types: `GitWorkspaceOptions`, `GitWorkspace`, `GitRepository`, `GitCredentials`, `GitCheckoutInfo`, `GitPushResult`, `GitRepositoryErrorCode`, `GitPushErrorCode`.

## Migration

`gitWorkspace` no longer returns a provider. Wrap it as above. Release old `tickets/<shortName>/repo` workspaces before upgrading; there is no migration. `checkoutPath` is removed, `checkout` now takes a repository name and `push` needs that name and the Sandbox. Replace `EXEC_OUTPUT_MAX` with `SANDBOX_OUTPUT_MAX`.

## Checkout recovery

Each prepare verifies every recorded checkout. Acquire and push verify the named checkout. A matching acquisition marker identifies the checkout; a missing marker triggers a filesystem probe. Errors propagate without recording a loss. An existing directory with a missing, malformed or different marker is left alone. Move it aside before calling `workspace_acquire`. A push from it is refused.

A verified absence changes `ready` to `lost`. The host saves one loss entry per batch before any fetch, with the last pushed commit or the checkout's starting commit. Prepare and acquire rebuild missing checkouts from the pushed branch or original base, using a new acquisition ID. An original directory returned before a new intent is saved is reused, edits intact. An interrupted `acquiring` operation reuses its intent; if the marker is already in place the checkout becomes ready without another move.

The prompt and `workspace_repositories` show historical losses separately from current availability. A loss means the directory was absent, not that edits were destroyed or a rebuild succeeded. Unpushed work cannot be reconstructed from the mirror.
