import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type Logger,
  PermanentError,
  silentLogger,
  type TicketInfo,
  type ToolContext,
  type ToolDefinition,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from '@fyllo-agent/core';
import { DEFAULT_BLOCKED_COMMANDS } from './blocked.js';
import { execOnHost } from './exec.js';
import { type GitCredentials, GitError, git, writeAskpass } from './git.js';
import { GitPushError, type GitPushResult, porcelainOutcome } from './push.js';
import { type Checkout, workspaceTools } from './tools.js';

/** What a playbook's `workspace` names. */
const KIND = 'git';
/** The ticket's branch is `fyllo/<ticket short name>`. */
const BRANCH_PREFIX = 'fyllo/';
/** The git identity of the worker's commits. */
const COMMITTER = { name: 'Fyllo', email: 'fyllo@localhost' };

/** The repository a ticket works on. */
export interface GitRepository {
  /** Clone URL, without credentials: `https://github.com/acme/shop.git`, or a local path. */
  url: string;
  /** The branch (or tag, or commit) the work starts from. Default: the repository's default branch. */
  base?: string;
}

export interface GitWorkspaceOptions {
  /** A directory on the host for the mirrors and the tickets' checkouts. Created when missing. */
  root: string;
  /** The repository every ticket works on. */
  repository: string | GitRepository;
  /**
   * Credentials for fetching and pushing `url`, on the host; `undefined` for none. Called for
   * every fetch and push, so a short-lived token is fresh. They never reach a workspace.
   */
  credentials?(url: string): GitCredentials | undefined | Promise<GitCredentials | undefined>;
  /** Commands `workspace_exec` refuses. Default `DEFAULT_BLOCKED_COMMANDS`; spread it to add to it. */
  blockedCommands?: readonly string[];
  log?: Logger;
}

/** A `WorkspaceProvider` that also tells where its files are, for host-side tools and tests. */
export interface GitWorkspace extends WorkspaceProvider {
  readonly kind: string;
  readonly tools: ToolDefinition[];
  /** The ticket's checkout directory (it may not exist). */
  checkoutPath(ticket: Pick<TicketInfo, 'shortName'>): string;
  /** The ticket's branch name. */
  branchName(ticket: Pick<TicketInfo, 'shortName'>): string;
  /** What the ticket's checkout was made from; `undefined` when it has none. */
  checkout(ticket: Pick<TicketInfo, 'shortName'>): Promise<GitCheckoutInfo | undefined>;
  /**
   * Host-side: pushes the ticket's branch to the repository, fast-forward only, with
   * `credentials`. Throws `GitPushError` for what the worker can fix.
   */
  push(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { signal: AbortSignal },
  ): Promise<GitPushResult>;
}

/** What a ticket's checkout was made from. */
export interface GitCheckoutInfo {
  url: string;
  /** The branch, tag or commit the work started from. */
  base: string;
  baseCommit: string;
  /** The ticket's branch. */
  branch: string;
  /** `branch`: the repository already had the ticket's branch, and the checkout continued it. */
  startedFrom: 'base' | 'branch';
}

/** What `prepare` records next to a checkout, so later calls need no network. */
interface Made {
  url: string;
  base: string;
  baseCommit: string;
  branch: string;
  /** `branch` when the repository already had the ticket's branch and the checkout continues it. */
  startedFrom: 'base' | 'branch';
  createdAt: string;
}

/**
 * A git checkout per ticket (design 02, "Workspace"): a bare mirror per repository on the
 * host, fetched with `credentials`; per ticket a local clone of it on `fyllo/<short name>`, a
 * home directory for its commands, and the `workspace_*` tools. Commands run on the host, in the
 * checkout, as the engine's user: there is no container.
 *
 * Layout under `root`: `mirrors/<repository>.git`, `tickets/<short name>/{repo,home}`.
 */
export function gitWorkspace(options: GitWorkspaceOptions): GitWorkspace {
  const log = options.log ?? silentLogger;
  const root = resolve(options.root);
  const mirrors = join(root, 'mirrors');
  const tickets = join(root, 'tickets');
  const lock = keyedLock();
  let askpass: Promise<string> | undefined;

  const ticketDir = (t: Pick<TicketInfo, 'shortName'>) => join(tickets, t.shortName);
  const branchName = (t: Pick<TicketInfo, 'shortName'>) => `${BRANCH_PREFIX}${t.shortName}`;

  const setup = async () => {
    askpass ??= (async () => {
      await mkdir(mirrors, { recursive: true });
      await mkdir(tickets, { recursive: true });
      return writeAskpass(root);
    })();
    return askpass;
  };

  const repositoryOf = async (ticket: TicketInfo): Promise<GitRepository> => {
    const r = options.repository;
    const repo = typeof r === 'string' ? { url: r } : r;
    if (!repo || typeof repo.url !== 'string' || repo.url === '') {
      throw new PermanentError(`gitWorkspace: no repository URL for ticket ${ticket.id}`);
    }
    if (hasPassword(repo.url)) {
      throw new PermanentError(
        'gitWorkspace: the repository URL carries a password; pass credentials() instead',
      );
    }
    return repo;
  };

  /** Creates the repository's mirror when missing, fetches it, and resolves `base`. */
  const fetchMirror = (url: string, base: string | undefined, signal: AbortSignal) =>
    lock(`mirror:${url}`, async () => {
      const ap = await setup();
      const mirror = join(mirrors, `${mirrorKey(url)}.git`);
      if (!(await exists(join(mirror, 'HEAD')))) {
        const tmp = `${mirror}.tmp-${randomBytes(4).toString('hex')}`;
        await git(['init', '--bare', '--quiet', tmp], { signal });
        await git(['config', 'remote.origin.url', url], { cwd: tmp });
        await git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'], { cwd: tmp });
        await git(['config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*'], {
          cwd: tmp,
        });
        await rm(mirror, { recursive: true, force: true });
        await rename(tmp, mirror);
      }
      const credentials = (await options.credentials?.(url)) ?? undefined;
      const remote = { cwd: mirror, signal, credentials, askpass: ap };
      await git(['fetch', '--prune', '--quiet', 'origin'], remote);
      let resolvedBase = base;
      if (resolvedBase === undefined) {
        const out = await git(['ls-remote', '--symref', 'origin', 'HEAD'], remote);
        const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out);
        if (!m?.[1]) {
          throw new PermanentError(
            `gitWorkspace: can't tell the default branch of ${url}; set the repository's base`,
          );
        }
        resolvedBase = m[1];
      }
      const baseCommit = await commitOf(mirror, resolvedBase);
      if (!baseCommit) {
        throw new PermanentError(
          `gitWorkspace: ${url} has no branch, tag or commit '${resolvedBase}'`,
        );
      }
      return { mirror, base: resolvedBase, baseCommit };
    });

  const handleOf = (ticket: TicketInfo, made: Made): WorkspaceHandle => {
    const start =
      made.startedFrom === 'branch'
        ? `It continues the branch as the repository had it (the work started from \`${made.base}\`).`
        : `It started from \`${made.base}\` at ${made.baseCommit.slice(0, 7)}.`;
    const describe = [
      `A git checkout of ${made.url} on the branch \`${made.branch}\`. ${start} Paths in the workspace tools are relative to the checkout.`,
      '',
      '- Read with workspace_list_files, workspace_read_file and workspace_search; change files with workspace_write_file and workspace_edit_file.',
      '- workspace_exec runs a shell command, with a time limit, in the checkout. Anything it starts in the background stops when the command ends, so start a server and use it in the same command.',
      "- Commit with git as usual. The workspace has no credentials: it can't push, and pushing from a command is refused.",
    ].join('\n');
    return {
      id: `${KIND}-${ticket.shortName}`,
      cwd: join(ticketDir(ticket), 'repo'),
      env: {},
      describe,
    };
  };

  const tools = workspaceTools({
    blockedCommands: options.blockedCommands ?? DEFAULT_BLOCKED_COMMANDS,
    checkout(ctx: ToolContext): Checkout {
      const repo = ctx.workspace?.cwd;
      // The handle is the framework's record of what `prepare` returned; check it anyway.
      if (!repo || dirname(dirname(repo)) !== tickets || basename(repo) !== 'repo') {
        throw new Error('no git workspace is prepared for this ticket');
      }
      return { repo, home: join(dirname(repo), 'home'), shortName: basename(dirname(repo)) };
    },
    run: (checkout, command, run) =>
      execOnHost(command, { cwd: checkout.repo, env: hostEnv(checkout) }, run),
  });

  /** A command's environment on the host: never this process's (it holds the secrets). */
  const hostEnv = (checkout: Checkout): Record<string, string> => ({
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    HOME: checkout.home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  });

  return {
    kind: KIND,
    tools,
    checkoutPath: (t) => join(ticketDir(t), 'repo'),
    branchName,

    async checkout(ticket) {
      const made = await madeOf(ticket);
      if (!made) return undefined;
      const { url, base, baseCommit, branch, startedFrom } = made;
      return { url, base, baseCommit, branch, startedFrom };
    },

    push(ticket, { signal }) {
      // Under the ticket's lock: a release can't remove the checkout halfway.
      return lock(`ticket:${ticket.shortName}`, async () => {
        const made = await madeOf(ticket);
        if (!made) {
          throw new GitPushError('no_checkout', `ticket ${ticket.id} has no checkout to push`);
        }
        return lock(`mirror:${made.url}`, () =>
          pushFromCheckout(made, ticket.shortName, join(ticketDir(ticket), 'repo'), signal),
        );
      });
    },

    prepare(ticket, signal) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        await setup();
        const dir = ticketDir(ticket);
        const record = join(dir, 'workspace.json');
        if (await exists(record)) {
          return handleOf(ticket, JSON.parse(await readFile(record, 'utf8')) as Made);
        }
        await removeLeftovers(ticket.shortName);
        // A directory without its record isn't ours to keep: it was never completed.
        await removeTree(dir);

        const repository = await repositoryOf(ticket);
        const { mirror, base, baseCommit } = await fetchMirror(
          repository.url,
          repository.base,
          signal,
        );
        const branch = branchName(ticket);
        const pushed = await commitOf(mirror, `refs/heads/${branch}`);
        const made: Made = {
          url: repository.url,
          base,
          baseCommit,
          branch,
          startedFrom: pushed ? 'branch' : 'base',
          createdAt: new Date().toISOString(),
        };

        // Built aside and renamed when complete, so a crash leaves no half-made checkout.
        const tmp = join(tickets, `.tmp-${ticket.shortName}-${randomBytes(4).toString('hex')}`);
        await mkdir(join(tmp, 'home'), { recursive: true });
        await writeFile(
          join(tmp, 'home', '.gitconfig'),
          `[user]\n\tname = ${COMMITTER.name}\n\temail = ${COMMITTER.email}\n`,
        );
        const repo = join(tmp, 'repo');
        await git(['clone', '--no-checkout', '--quiet', mirror, repo], { signal });
        await git(['checkout', '--quiet', '-B', branch, pushed ?? baseCommit], {
          cwd: repo,
          signal,
        });
        await git(['remote', 'set-url', 'origin', repository.url], { cwd: repo });
        await writeFile(join(tmp, 'workspace.json'), `${JSON.stringify(made, null, 2)}\n`);
        await rename(tmp, dir);
        log.info('git workspace prepared', {
          ticket: ticket.id,
          branch,
          base,
          from: made.startedFrom,
        });
        return handleOf(ticket, made);
      });
    },

    release(ticket, mode) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        // Nothing runs between commands, so 'keep' has nothing to stop.
        if (mode === 'destroy') {
          await removeTree(ticketDir(ticket));
          await removeLeftovers(ticket.shortName);
        }
      });
    },
  };

  async function madeOf(ticket: Pick<TicketInfo, 'shortName'>): Promise<Made | undefined> {
    try {
      return JSON.parse(await readFile(join(ticketDir(ticket), 'workspace.json'), 'utf8')) as Made;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }

  /** Fetches the branch from the checkout into a private ref of the mirror, then pushes it. */
  async function pushFromCheckout(
    made: Made,
    shortName: string,
    checkout: string,
    signal: AbortSignal,
  ): Promise<GitPushResult> {
    const ap = await setup();
    const mirror = join(mirrors, `${mirrorKey(made.url)}.git`);
    const ref = `refs/fyllo/push/${shortName}`;
    try {
      await git(
        [
          '-c',
          'transfer.fsckObjects=true',
          '-c',
          'fetch.fsckObjects=true',
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          checkout,
          `+refs/heads/${made.branch}:${ref}`,
        ],
        { cwd: mirror, signal },
      );
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      throw new GitPushError(
        'fetch',
        `the branch ${made.branch} could not be read from the checkout: ${e.stderr.trim().slice(-500)}`,
      );
    }
    const commit = (
      await git(['rev-parse', '--verify', `${ref}^{commit}`], { cwd: mirror })
    ).trim();
    const ahead = await git(['rev-list', '--count', `${made.baseCommit}..${commit}`], {
      cwd: mirror,
    });
    if (Number(ahead.trim()) === 0) {
      throw new GitPushError(
        'nothing_to_push',
        `the branch ${made.branch} has no commits beyond ${made.base}; commit the changes first`,
      );
    }
    const credentials = (await options.credentials?.(made.url)) ?? undefined;
    let out: string;
    try {
      out = await git(['push', '--porcelain', 'origin', `${ref}:refs/heads/${made.branch}`], {
        cwd: mirror,
        signal,
        credentials,
        askpass: ap,
      });
    } catch (e) {
      const rejected = e instanceof GitError ? porcelainOutcome(e.stdout) : undefined;
      if (rejected?.flag === '!') {
        if (/non-fast-forward|fetch first|stale info/.test(rejected.summary)) {
          throw new GitPushError(
            'not_fast_forward',
            `the repository's ${made.branch} has commits this branch doesn't (${rejected.summary}); a forced push is not available`,
          );
        }
        throw new GitPushError('rejected', `the repository refused the push: ${rejected.summary}`);
      }
      throw e;
    }
    const outcome = porcelainOutcome(out);
    await git(['update-ref', `refs/heads/${made.branch}`, commit], { cwd: mirror });
    log.info('git workspace pushed', { branch: made.branch, commit, outcome: outcome?.summary });
    return {
      url: made.url,
      branch: made.branch,
      commit,
      created: outcome?.flag === '*',
      upToDate: outcome?.flag === '=',
    };
  }

  async function removeLeftovers(shortName: string) {
    let names: string[];
    try {
      names = await readdir(tickets);
    } catch {
      return;
    }
    for (const n of names) {
      if (n.startsWith(`.tmp-${shortName}-`)) await removeTree(join(tickets, n));
    }
  }
}

/** The commit `rev` names in the mirror, or `undefined`. */
async function commitOf(mirror: string, rev: string): Promise<string | undefined> {
  try {
    return (
      await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { cwd: mirror })
    ).trim();
  } catch {
    return undefined;
  }
}

/** `github.com-acme-shop-1a2b3c4d`: readable, and unique per URL. */
export function mirrorKey(url: string): string {
  const readable = url
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^[^@/]*@/, '')
    .replace(/\.git$/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(-60);
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 8);
  return `${readable || 'repo'}-${hash}`;
}

function hasPassword(url: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  try {
    return new URL(url).password !== '';
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `rm -rf`, also when a command left directories without write permission. */
async function removeTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EACCES') throw e;
    await makeWritable(path);
    await rm(path, { recursive: true, force: true });
  }
}

async function makeWritable(path: string): Promise<void> {
  try {
    await chmod(path, 0o700);
  } catch {
    return;
  }
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) await makeWritable(join(path, e.name));
  }
}

/** Runs `fn` after every earlier call with the same key has finished. */
function keyedLock() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return next;
  };
}
