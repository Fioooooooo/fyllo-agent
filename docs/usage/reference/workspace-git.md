# `@fyllo-agent/workspace-git` reference

A `WorkspaceProvider` (kind `git`) that gives each ticket its own checkout of a repository, on its own branch, with tools to read, search, edit files and run commands, and a container per ticket for those commands. No third-party dependencies; it runs the `git`, `grep` and `docker` programs, which must be on the host's `PATH` (`docker` only with containers).

```bash
pnpm add @fyllo-agent/core @fyllo-agent/workspace-git
```

Requires Node.js 22.13 or later, git 2.30 or later, and Linux (macOS works with `isolation: 'none'`). Containers need Docker on the same machine as the engine.


## `gitWorkspace(options): GitWorkspace`

```ts
import { createFramework, definePlaybook } from '@fyllo-agent/core';
import { gitWorkspace } from '@fyllo-agent/workspace-git';

const git = gitWorkspace({
  root: '/var/lib/my-app/workspaces',
  repository: 'https://github.com/acme/shop.git',
  isolation: { container: { image: 'my-app-dev:latest', network: 'fyllo-registries' } },
  credentials: async (url) => ({ username: 'x-access-token', password: await installationToken() }),
  notes: 'Install with `npm ci`. Run the tests with `npm test`; one file with `npx vitest run <file>`.',
});

const bugfix = definePlaybook({ /* … */ workspace: 'git' });   // brings the workspace_* tools

const fyllo = createFramework({ /* store, runtime, sources, gate */ playbooks: [bugfix], workspaces: [git] });
```

| Option | Default | Meaning |
|---|---|---|
| `root` | required | A directory on the host for the mirrors and checkouts. Created when missing. Keep it out of any directory a web server or another user can read. |
| `repository` | required | The repository: a URL, `{ url, base }`, or a function of the ticket (`TicketInfo`) returning `{ url, base? }`. `url` is a clone URL **without credentials** (a URL with a password is refused) or a local path. `base` is the branch, tag or commit the work starts from; default: the repository's default branch. |
| `isolation` | required | `{ container: { image, … } }`: commands run in a container per ticket, see [Containers](#containers). `'none'`: commands run on the host, for tests and single-user trials only, see [Isolation](#isolation). |
| `credentials(url)` | none | Credentials for fetching and pushing `url` on the host: `{ username, password }` (for a GitHub token: username `x-access-token`, the token as password), or `undefined`. With `@fyllo-agent/source-github`, pass `github.gitCredentials`. Called for every fetch and push, so a short-lived token is fresh. Without it, git uses the host's own configuration (SSH keys, credential helpers). |
| `kind` | `'git'` | What a playbook's `workspace` names. |
| `branchPrefix` | `'fyllo/'` | The ticket's branch is `<branchPrefix><ticket short name>`, e.g. `fyllo/bugfix-null-pointer-on-login-7k2qpx`. |
| `env` | `{}` | Variables for every command, e.g. `{ NODE_ENV: 'test' }`. Also the handle's `env`. **Not secrets**: the worker can print them. |
| `blockedCommands` | `DEFAULT_BLOCKED_COMMANDS` | Commands `workspace_exec` refuses. Replaces the default; to add to it: `[...DEFAULT_BLOCKED_COMMANDS, 'curl']`. |
| `committer` | `{ name: 'Fyllo', email: 'fyllo@localhost' }` | The git identity of the worker's commits. |
| `notes` | none | Added to the workspace's description in the worker's prompt: how to install, run the app and run the tests. A string or a function of the ticket. Markdown. |
| `log` | silent | A `Logger`. |

`GitWorkspace` is a `WorkspaceProvider` with more methods, for host-side tools and tests: `checkoutPath(ticket)` (the checkout's directory), `branchName(ticket)`, `checkout(ticket)` and `push(ticket, { signal })` (see [Pushing](#pushing)).

### What `prepare` does

For a ticket's first `prepare`:

1. **The mirror.** A bare repository per URL under `<root>/mirrors/`, with the repository's branches and tags. Created when missing, then fetched (`git fetch --prune`). Credentials from `credentials(url)` reach git through `GIT_ASKPASS` for that one command; they are never written to a file, a configuration or a URL.
2. **The base.** `base`, or the repository's default branch (asked from the remote). A base the repository lacks is a `PermanentError`: the ticket shows as blocked.
3. **The checkout.** A clone of the mirror at `<root>/tickets/<short name>/repo` (local and hardlinked, so it is quick and small), on the branch `<branchPrefix><short name>`, from the base. If the repository already has that branch (it was pushed before, and the ticket is resumed), the checkout continues it. `origin` is the repository's URL, so `origin/main` and `git diff origin/main` work.
4. **The home.** `<root>/tickets/<short name>/home`, the `HOME` of the ticket's commands, with a `.gitconfig` holding the `committer` identity.
5. **The container** (with containers): started, see [Containers](#containers).

Everything is built in a temporary directory and renamed when complete, so a crash leaves no half-made checkout; the next `prepare` removes the leftovers and starts again. Later calls for the same ticket (every launch, after a restart, after `keep`) return the existing checkout with its changes and don't fetch; they start the ticket's container if it is stopped and create it if it is gone.

The handle: `id` `git-<short name>`, `cwd` the checkout, `env` the `env` option, and a `describe` for the worker's prompt that names the repository, the branch, the base, the tools and your `notes`.

### What `release` does

- `destroy` (outcomes `done`, `dropped`, `closed`): removes the container, the checkout and its home. The mirror stays for the next ticket.
- `keep` (`failed`, `stopped`): stops the container (`docker stop`; it stays, so you can `docker start` it and look inside) and keeps the checkout, commits included, for a person to look at: `git -C <root>/tickets/<short name>/repo log`. Delete them yourself when done (`docker rm fyllo-<short name>`).

### The checkout belongs to the worker

The worker's commands can change anything in the checkout, its `.git/config` and hooks included. So host-side code **must not run git on a checkout** once the worker has used it, not even a `git fetch` from it:

- Inside it, a hook or a configured program (`core.fsmonitor`, a filter) would run on the host, with the host's credentials.
- Fetching from it follows its redirects: a `.git` file saying `gitdir: /some/other/repo`, or `.git/objects/info/alternates`, makes git read another repository on the host. What you then push could be another ticket's work or a private repository.

To push a ticket's branch, use `push` below. It never reads the checkout as a repository.

### Pushing

```ts
const result = await git.push(ticket, { signal });
// { url, branch: 'fyllo/<short name>', commit, created: boolean, upToDate: boolean }
const made = await git.checkout(ticket);
// { url, base, baseCommit, branch, startedFrom: 'base' | 'branch' } | undefined
```

`push` sends the ticket's own branch to the repository, host-side:

1. The workspace makes a bundle where the ticket's commands run (in its container): `git bundle create $HOME/.fyllo/push.bundle refs/heads/<branch> ^<base commit>`. A redirect in the checkout's `.git` can then reach only what the container sees. So **the image needs `git`**, which commits need anyway.
2. The host copies the bundle out as the file tools open files (no symlink, the opened file inside the ticket's home), at most `PUSH_BUNDLE_MAX_BYTES` (1 GiB), into the ticket's directory, which no container mounts.
3. In the mirror: `git bundle verify`, then a fetch of the branch from the copy into `refs/fyllo/push/<short name>`, with `transfer.fsckObjects`.
4. `git push origin refs/fyllo/push/<short name>:refs/heads/<branch>` with `credentials(url)`. **Fast-forward only**: it never overwrites commits a person pushed to the branch. On success the mirror's branch follows, so a resumed ticket continues from what was pushed.

Only the ticket's branch is pushed: other branches and tags in the checkout stay there. It runs under the ticket's lock, so a `release` waits for it. Failures the worker can act on throw `GitPushError` with a `code`:

| `code` | When |
|---|---|
| `no_checkout` | The ticket has no checkout (never prepared, or destroyed). |
| `nothing_to_push` | The branch has no commits beyond the base. |
| `not_fast_forward` | The remote branch has commits the ticket's branch doesn't, or the worker rewrote history. Forcing comes later. |
| `bundle` | The workspace couldn't make the bundle (the branch is gone, the checkout's `.git` is broken), or the bundle is missing, a symlink, too big, or refused by `git bundle verify` or fsck. |
| `rejected` | The repository refused the push for another reason: a protected branch, a server hook. |

Anything else (network, authentication) throws as it is. With `isolation: 'none'` step 1 runs on the host, like every command in that mode.

The GitHub tools of `@fyllo-agent/source-github` call `push` for you.

## The tools

Every worker on a playbook with `workspace: 'git'` gets these, next to its playbook's `tools`. They act on the calling ticket's checkout. Paths are relative to it.

| Tool | Risk | Arguments | What it does |
|---|---|---|---|
| `workspace_list_files` | `read` | `dir?` | Lists files recursively, at most 1,000. Names `.git` and `node_modules` without listing them; shows symlinks as `path -> target` without following them. |
| `workspace_read_file` | `read` | `path` | A text file, up to 1,000,000 bytes. A directory, a binary or a bigger file is a tool error. |
| `workspace_search` | `read` | `pattern`, `dir?`, `glob?`, `ignoreCase?` | `grep -rnIE` where the commands run (in the container, so the image needs GNU grep): an extended regular expression over the text files, `path:line:text`, at most 200 lines. Skips `.git` and `node_modules`; doesn't follow symlinks. |
| `workspace_write_file` | `draft` | `path`, `content` | Creates or replaces a file; creates missing directories. |
| `workspace_edit_file` | `draft` | `path`, `oldText`, `newText`, `all?` | Replaces `oldText`, which must occur exactly once (or every occurrence with `all: true`). The text is literal: no patterns, no `$&`. |
| `workspace_exec` | `draft` | `command`, `timeoutSeconds?` | Runs `sh -c command` in the checkout (in the container, in `/workspace`). See below. |

**Paths stay inside the checkout.** An absolute path or one with `..` is an invalid argument. Then the real location is checked, symlinks resolved: a path that really lies outside the checkout is refused, so a symlink a command created can't reach the host's files. The file tools never write inside `.git` (git commands can). And because a command could swap a directory for a symlink right after that check, the file tools open the file without following a symlink and check where the opened file really is (on Linux), so the race can't reach the host's files either.

### `workspace_exec`

- **Time limit:** 120 s, or `timeoutSeconds` (at most 600). At the limit, or when the worker's turn is interrupted, the command's whole process group gets `SIGTERM`, then `SIGKILL` 2 s later, and the result is a tool error. In a container this happens inside it, so nothing of the command keeps running there.
- **Background processes:** in a container they keep running until the ticket's workspace is released, so a worker can start a server in one command and test against it in the next (`npm start > app.log 2>&1 &`). With `isolation: 'none'` they stop when the command ends: start a server and use it in one command.
- **Result:** `Exit code <n> after <s> s.`, then the output (stdout and stderr together). A non-zero exit code is not a tool error: a failing test is information. Output over 3,000 characters comes as its last 3,000 characters first (where errors and test summaries are, inside what the model sees inline), then the whole output; beyond 200,000 characters the middle is cut. `data` holds `exitCode`, `signal`, `durationMs`, `stopped` (`'timeout'`, `'aborted'` or `null`) and `outputChars`.
- **Environment:** a clean one, never the engine's (which holds your secrets): `LANG=C.UTF-8`, `TERM=dumb`, your `env`, then `HOME` (the ticket's home; `/home/fyllo` in a container), `GIT_TERMINAL_PROMPT=0` and `GIT_CONFIG_NOSYSTEM=1`. `PATH` is the image's in a container, the host's with `isolation: 'none'`.
- **Blocked commands** are refused before anything runs, as a tool error. `DEFAULT_BLOCKED_COMMANDS`: `git push`, `ssh`, `scp`, `sftp`, `kubectl`, `helm`, `gh`, `aws`, `gcloud`, `gsutil`, `az`, `doctl`, `terraform`.

## `blockedBy(command, blocked): string | undefined`

The entry of `blocked` that a command line runs, as `workspace_exec` checks it. It splits the line at `;`, `&&`, `||`, `|`, `&`, newlines, `$(`, backticks and parentheses, drops quotes, skips variable assignments and wrappers (`env`, `sudo`, `nohup`, `timeout`, `xargs`, …), looks into `sh -c '…'`, and compares the command's name (`/usr/bin/ssh` is `ssh`). An entry of several words needs them as the first words after the command's options: `git -C dir push` is `git push`; `git commit -m "push"` is not.

**This stops mistakes, not an adversary.** A determined command gets around any such check (`$(printf gi)t push`). What makes `workspace_exec` safe to run without approval is that the workspace has no credentials and no route to anything that matters, not this list.

## Containers

```ts
isolation: {
  container: {
    image: 'my-app-dev:latest',     // required
    network: 'fyllo-registries',    // default 'none'
    cpus: 2,                        // default 2
    memory: '4g',                   // default '4g'
    pidsLimit: 1024,                // default 1024
    docker: 'docker',               // the CLI, default 'docker' on PATH
    compose: { repositoryFile: 'ops/compose.test.yml' },   // optional, see Docker compose
  },
},
```

Each ticket gets a container named `fyllo-<short name>`, started by `prepare` through the `docker` CLI, with:

- the checkout mounted at `/workspace` (the working directory) and the ticket's home at `/home/fyllo`; nothing else of the host;
- the engine's user id and group id (`--user`), so the files it writes belong to the host user, who can push and delete them;
- every Linux capability dropped and `no-new-privileges`: no root, no `sudo`, no `apt-get install` at run time;
- CPU, memory and process limits;
- the network you choose, `none` by default;
- an idle shell as its main process (with `--init`); each command is a `docker exec`;
- labels `fyllo.workspace` (the handle's id) and `fyllo.root` (your `root`). A container of the same name that another `root` made is refused.

**The image** is your development environment: the language toolchain, `sh`, `git` (for the worker's commits) and GNU `grep` (for `workspace_search`). Debian- and Ubuntu-based images have `sh` and GNU grep; slim images often lack `git`. Install the project's tools and anything the tests need into the image, since the container can't install system packages. A sketch:

```dockerfile
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
```

**The network.** With `none` (the default) the container reaches nothing; a worker can read, edit, build and test only what is already there. Most projects need to install dependencies, so give it a network that reaches your package registries and nothing else that matters: never production, never internal services the agent shouldn't touch. For example a user-defined network whose egress your firewall limits:

```bash
docker network create fyllo-registries
# then allow only your registries' addresses for that bridge in the host firewall
```

**Docker access is root-equivalent.** Whoever can talk to the Docker daemon can start a privileged container that mounts `/` of its host. The engine needs that access to start containers, so run the engine as a dedicated user, on a machine for this purpose, and treat the engine's account like root on it. The containers themselves get no access to Docker (the socket is not mounted).

**The daemon must be on the engine's machine.** Bind mounts name paths on the daemon's machine, so `DOCKER_HOST` pointing at another machine doesn't work. Rootless Docker on the same machine works.

**When things go wrong:** a missing image (or a name Docker can't pull) is a `PermanentError`, so the ticket shows as blocked; other Docker failures are retried. If a container stops or is removed (a reboot, a person), the next `prepare` or command starts or recreates it; the files are on the host and survive.

## Docker compose

Services the worker's tests need (a database, a cache, a fake of an external API) run as a docker compose project per ticket, next to its container:

```ts
isolation: {
  container: {
    image: 'my-app-dev:latest',
    compose: {
      repositoryFile: 'ops/compose.test.yml',   // or file: '/etc/my-app/compose.test.yml'
      env: { POSTGRES_VERSION: '17' },          // for ${…} in the file; not secrets
      waitSeconds: 120,                         // default 120
    },
  },
},
```

```yaml
# ops/compose.test.yml in the repository
services:
  db:
    image: postgres:${POSTGRES_VERSION}
    environment:
      POSTGRES_PASSWORD: test          # a throwaway test password, not a secret
    volumes:
      - ./db/init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "postgres"]
      interval: 2s
```

The worker's commands then reach `db:5432` by name.

**Where the file comes from.** Either `file`, an absolute path on the host that your application provides, or `repositoryFile`, a path in the repository. A repository file is read at the commit the ticket's work started from, never from the checkout: the worker can edit the checkout, and a compose file is enough to mount the host's files or run privileged containers. The file's directory at that commit is copied into the ticket's directory (no container mounts it), so relative paths like `./db/init.sql` work. The services therefore run the base commit's configuration, whatever the worker changes.

**What a compose file may not do.** Before starting it, the provider asks `docker compose config` for the file as compose would run it and refuses it, as a permanent failure that names every problem, when it:

- builds images (`build`): use images; the code under test runs in the worker's container;
- is `privileged`, uses host namespaces (`pid`, `ipc`, `uts`, `userns_mode`, `cgroup`), `network_mode`, `cap_add`, `devices`, or unconfined `security_opt`;
- publishes `ports` or sets `container_name`;
- bind-mounts anything outside the compose file's directory (symlinks resolved), or reads secret or config files from outside it, or secrets from the environment;
- uses external networks, volumes, secrets or configs, or any network but the default.

**Networks.** The project's default network is made `internal`: the services reach each other and the ticket's container, and nothing else. The ticket's container starts on that network; with a `network` chosen as well (for registries), it is connected to both. The services never are.

**Variables.** `docker compose` runs with a clean environment: how to reach Docker (`PATH`, `HOME`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, …) and `compose.env`. Compose fills `${…}` from its environment, so the engine's own variables, which hold your secrets, never reach it. A `.env` file next to the compose file is read as usual.

**Lifecycle.** `prepare` runs `docker compose up --detach --wait` before starting the container, and again on every later `prepare` (which starts stopped services). The workspace description lists the services by name. `keep` stops them; `destroy` runs `docker compose down --volumes`. The project's name is the container's: `fyllo-<short name>`.

## Isolation

With `isolation: 'none'` a command runs **on the host, as the engine's user**. The clean environment keeps the engine's secrets out of its variables, but the command can still read any file that user can: `~/.ssh`, other tickets' checkouts, the engine's configuration, and the network the host can reach. SSH uses the user's keys whatever `HOME` says. So use it only:

- in tests (this package's own tests run this way), and
- for a single-user trial on a machine and account that hold nothing you'd mind the model reading.

For anything else, use [containers](#containers).

## Constants

`EXEC_DEFAULT_TIMEOUT_S` (120), `EXEC_MAX_TIMEOUT_S` (600), `EXEC_TAIL_CHARS` (3,000), `EXEC_OUTPUT_MAX` (200,000), `DEFAULT_BLOCKED_COMMANDS`, `CONTAINER_WORKDIR` (`/workspace`), `CONTAINER_HOME` (`/home/fyllo`). Types: `GitWorkspaceOptions`, `GitWorkspace`, `GitRepository`, `GitCredentials`, `ContainerOptions`, `ComposeOptions`.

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
const git = gitWorkspace({ root: join(dir, 'root'), repository: join(dir, 'remote.git'), isolation: 'none' });
```

With `isolation: 'none'` the tests need no Docker. Run it in a scenario with a scripted model (see [Testing your application](../testing.md)); the tools work on real files. For tests that don't need git, `fakeWorkspace()` from `@fyllo-agent/testing` has in-memory files and the same names for its file tools.
