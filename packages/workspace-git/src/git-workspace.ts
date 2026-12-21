import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  type Logger,
  PermanentError,
  silentLogger,
  type TicketInfo,
  type ToolDefinition,
} from '@fyllo-agent/core';
import type { Sandbox } from '@fyllo-agent/core/spi';
import type { SandboxedWorkspace } from '@fyllo-agent/sandbox';
import { type GitCredentials, GitError, git, writeAskpass } from './git.js';
import { GitPushError, type GitPushResult, porcelainOutcome } from './push.js';
import { workspaceTools } from './tools.js';

export interface GitRepository {
  /** Clone URL, without credentials: `https://github.com/acme/shop.git`, or a local path (tests). */
  url: string;
  /** The branch, tag or commit work starts from. Default: the repository's default branch. */
  base?: string;
  /** One line for the Worker: what this repository is. Shown in `describe`. */
  about?: string;
}

export interface GitWorkspaceOptions {
  /** A directory on the host for the mirrors, the Tickets' records and temporary files. */
  root: string;
  /** One repository, checked out at `prepare`. Set this or `repositories`. */
  repository?: string | GitRepository;
  /** The allowlist, by name. A name is also the checkout's directory. */
  repositories?: Record<string, GitRepository>;
  /** Allowlist names to check out at `prepare`. Default: none (with `repository`: that one). */
  checkout?: string[];
  /** Host-side credentials per URL, called for every fetch and push. */
  credentials?(url: string): GitCredentials | undefined | Promise<GitCredentials | undefined>;
  log?: Logger;
}

export interface GitWorkspace extends SandboxedWorkspace {
  readonly tools: ToolDefinition[];
  readonly repositories: Readonly<Record<string, Readonly<GitRepository>>>;
  branchName(ticket: Pick<TicketInfo, 'shortName'>): string;
  /**
   * The allowlist name a tool means: `name`, or the only entry when `name` is omitted. Throws
   * when `name` is unknown, or omitted with more than one entry.
   */
  repositoryName(name: string | undefined): string;
  /** A checkout's record, or `undefined` when the Ticket has none for `repository`. */
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
    repository: string,
  ): Promise<GitCheckoutInfo | undefined>;
  /** Host-side push of the Ticket's branch in one checkout. Throws `GitPushError`. */
  push(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { repository: string; sandbox: Sandbox; signal: AbortSignal },
  ): Promise<GitPushResult>;
}

/** What a checkout was made from. Its directory in the Sandbox is `<repository>/`. */
export interface GitCheckoutInfo {
  repository: string;
  url: string;
  base: string;
  baseCommit: string;
  branch: string;
  startedFrom: 'base' | 'branch';
}

interface CheckoutRecord {
  url: string;
  base: string; // resolved branch, tag or commit name
  baseKind: 'branch' | 'tag' | 'commit'; // decides which base ref the checkout gets
  baseCommit: string; // what `base` was at the first checkout; kept across rebuilds
  startedFrom: 'base' | 'branch';
}

interface TicketRecord {
  /** `fyllo/<shortName>`. */
  branch: string;
  checkouts: Record<string, CheckoutRecord>; // by allowlist name
}

type Context = { sandbox: Sandbox; signal: AbortSignal };
type Ticket = Pick<TicketInfo, 'shortName'>;
const env = {
  GIT_AUTHOR_NAME: 'Fyllo',
  GIT_AUTHOR_EMAIL: 'fyllo@localhost',
  GIT_COMMITTER_NAME: 'Fyllo',
  GIT_COMMITTER_EMAIL: 'fyllo@localhost',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};

/** Runs a command in the Sandbox and throws with its output when it fails. */
async function run(sandbox: Sandbox, signal: AbortSignal, command: string[], cwd?: string) {
  const result = await sandbox.exec(command, { signal, env, timeoutMs: 120000, cwd });
  if (result.exitCode !== 0 || result.stopped)
    throw new Error(
      `${command.join(' ')} failed (${result.stopped ?? result.exitCode}): ${result.output.slice(-500)}`,
    );
  return result.output;
}

async function present(name: string, { sandbox, signal }: Context) {
  const probe = await sandbox.exec(['test', '-e', `${name}/.git`], { signal, timeoutMs: 10000 });
  return probe.exitCode === 0;
}

export function gitWorkspace(options: GitWorkspaceOptions): GitWorkspace {
  let repositories: Record<string, GitRepository>;
  let eager: string[];
  if (options.repository !== undefined) {
    const repo =
      typeof options.repository === 'string' ? { url: options.repository } : options.repository;
    const name = basename(repo.url, '.git').toLowerCase();
    repositories = { [name]: repo };
    eager = [name];
  } else {
    repositories = options.repositories as Record<string, GitRepository>;
    eager = options.checkout ?? [];
  }
  const names = Object.keys(repositories);
  const only = names.length === 1 ? names[0] : undefined;
  const cwd = only && eager.includes(only) ? only : undefined;
  function repositoryName(name: string | undefined) {
    if (name === undefined) {
      if (only) return only;
      throw new Error(`Specify a repository: ${names.join(', ')}`);
    }
    if (!names.includes(name))
      throw new Error(`Unknown repository '${name}'. Choose from: ${names.join(', ')}`);
    return name;
  }
  const log = options.log ?? silentLogger;
  const root = resolve(options.root);
  const mirrors = join(root, 'mirrors');
  const records = join(root, 'records');
  const tmp = join(root, 'tmp');
  const lock = keyedLock();
  let askpass: Promise<string> | undefined;
  const branchName = (t: Ticket) => `fyllo/${t.shortName}`;
  const recordPath = (t: Ticket) => join(records, `${t.shortName}.json`);
  const bundlePath = (t: Ticket, name: string) => join(tmp, `${t.shortName}-${name}.bundle`);
  const mirrorPath = (url: string) => join(mirrors, `${mirrorKey(url)}.git`);
  const credentialsFor = async (url: string) => (await options.credentials?.(url)) ?? undefined;

  const setup = async () => {
    askpass ??= (async () => {
      await mkdir(mirrors, { recursive: true });
      await mkdir(records, { recursive: true });
      await mkdir(tmp, { recursive: true });
      return writeAskpass(root);
    })();
    return askpass;
  };

  async function load(ticket: Ticket): Promise<TicketRecord> {
    try {
      return JSON.parse(await readFile(recordPath(ticket), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { branch: branchName(ticket), checkouts: {} };
    }
  }
  const save = (ticket: Ticket, record: TicketRecord) =>
    writeFile(recordPath(ticket), JSON.stringify(record));

  /** Creates the repository's mirror when missing, fetches it, and resolves `base` once. */
  async function fetchMirror(
    { url, base }: GitRepository,
    existing: CheckoutRecord | undefined,
    signal: AbortSignal,
  ) {
    const ap = await setup();
    const mirror = mirrorPath(url);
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
    const credentials = await credentialsFor(url);
    const remote = { cwd: mirror, signal, credentials, askpass: ap };
    await git(['fetch', '--prune', '--quiet', 'origin'], remote);
    if (existing) return { mirror, ...existing };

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
    const baseKind: CheckoutRecord['baseKind'] = (await commitOf(
      mirror,
      `refs/heads/${resolvedBase}`,
    ))
      ? 'branch'
      : (await commitOf(mirror, `refs/tags/${resolvedBase}`))
        ? 'tag'
        : 'commit';
    return { mirror, base: resolvedBase, baseCommit, baseKind };
  }

  /** Bundles the start commit and the base ref from the mirror into `file`. */
  function bundle(record: TicketRecord, name: string, file: string, signal: AbortSignal) {
    const repository = repositories[name] as GitRepository;
    return lock(`mirror:${repository.url}`, async () => {
      const { mirror, base, baseKind, baseCommit } = await fetchMirror(
        repository,
        record.checkouts[name],
        signal,
      );
      const tip = await commitOf(mirror, `refs/heads/${record.branch}`);
      const entry: CheckoutRecord = {
        url: repository.url,
        base,
        baseKind,
        baseCommit,
        startedFrom: tip ? 'branch' : 'base',
      };
      const start = `refs/fyllo/start/${record.branch.slice('fyllo/'.length)}`;
      const refs = [start];
      const specs = [`${start}:refs/fyllo/start`];
      if (baseKind === 'branch') {
        refs.push(`refs/heads/${base}`);
        specs.push(`refs/heads/${base}:refs/remotes/origin/${base}`);
      } else if (baseKind === 'tag') {
        refs.push(`refs/tags/${base}`);
        specs.push(`refs/tags/${base}:refs/tags/${base}`);
      }
      await git(['update-ref', start, tip ?? baseCommit], { cwd: mirror, signal });
      await git(['bundle', 'create', file, ...refs], { cwd: mirror, signal });
      await git(['update-ref', '-d', start], { cwd: mirror });
      return { entry, specs };
    });
  }

  /** Checks `name` out into the Sandbox: built in `.fyllo/`, moved into `<name>/` when complete. */
  async function acquire(ticket: Ticket, record: TicketRecord, name: string, ctx: Context) {
    const { sandbox, signal } = ctx;
    const file = bundlePath(ticket, name);
    const dir = `.fyllo/tmp-${name}`;
    const transfer = `.fyllo/${name}.bundle`;
    try {
      const { entry, specs } = await bundle(record, name, file, signal);
      await run(sandbox, signal, ['rm', '-rf', dir]);
      await sandbox.writeFile(transfer, await readFile(file), { signal });
      await run(sandbox, signal, ['git', 'init', '--quiet', dir]);
      await run(sandbox, signal, ['git', 'fetch', '--quiet', `../${name}.bundle`, ...specs], dir);
      await run(
        sandbox,
        signal,
        ['git', 'checkout', '--quiet', '-B', record.branch, 'refs/fyllo/start'],
        dir,
      );
      await run(sandbox, signal, ['git', 'update-ref', '-d', 'refs/fyllo/start'], dir);
      await run(sandbox, signal, ['git', 'remote', 'add', 'origin', entry.url], dir);
      await run(sandbox, signal, ['rm', '-f', transfer]);
      record.checkouts[name] = entry;
      await save(ticket, record);
      await run(sandbox, signal, ['mv', dir, name]);
    } finally {
      await rm(file, { force: true });
    }
  }

  /** The recorded checkouts that are present; a missing one (a new Sandbox) is checked out again. */
  async function restore(ticket: Ticket, record: TicketRecord, ctx: Context) {
    for (const name of Object.keys(record.checkouts))
      if (!(await present(name, ctx))) await acquire(ticket, record, name, ctx);
  }

  const allowed = Object.entries(repositories).map(
    ([name, repo]) => `- ${name}: ${repo.about ?? repo.url}`,
  );
  function describe(record: TicketRecord) {
    const made = cwd ? info(record, cwd) : undefined;
    const intro: string[] = [];
    if (made) {
      const start =
        made.startedFrom === 'branch'
          ? `It continues the branch as the repository had it (the work started from \`${made.base}\`).`
          : `It started from \`${made.base}\` at ${made.baseCommit.slice(0, 7)}.`;
      intro.push(
        `A git checkout of ${made.url} on the branch \`${made.branch}\`. ${start} Paths in the workspace tools are relative to the checkout.`,
      );
    } else {
      intro.push(
        `Git repositories you may check out with workspace_acquire({ repository }). Each checkout is in \`<name>/\` on the branch \`${record.branch}\`. Paths in the workspace tools are relative to the ${cwd ? 'checkout' : 'workspace root'}.`,
        '',
        ...allowed,
        '',
        `Checked out now: ${Object.keys(record.checkouts).join(', ') || 'none'}. workspace_repositories shows the current state.`,
      );
    }
    const base = made
      ? record.checkouts[made.repository]?.baseKind === 'branch'
        ? `\`origin/${made.base}\` is the base branch. `
        : ''
      : '`origin/<base>` is each checkout’s base branch. ';
    return [
      ...intro,
      '',
      '- Read with workspace_read_file and workspace_search; change files with workspace_write_file and workspace_edit_file.',
      `- workspace_exec runs a command, with a time limit${cwd ? ', in the checkout' : '; set cwd to a checkout'}. Anything it starts in the background stops when the command ends, so start a server and use it in the same command.`,
      `- Commit with git as usual. ${base}The workspace has no credentials: a host tool pushes a branch; ${only ? 'you may omit its name' : 'name the repository'}.`,
    ].join('\n');
  }

  function info(record: TicketRecord, repository: string): GitCheckoutInfo | undefined {
    const entry = record.checkouts[repository];
    if (!entry) return;
    const { url, base, baseCommit, startedFrom } = entry;
    return { repository, branch: record.branch, url, base, baseCommit, startedFrom };
  }

  function acquireTool(ticket: Ticket, ctx: Context, requested?: string) {
    return lock(`ticket:${ticket.shortName}`, async () => {
      const name = repositoryName(requested);
      const record = await load(ticket);
      const already = Object.hasOwn(record.checkouts, name) && (await present(name, ctx));
      if (!already) await acquire(ticket, record, name, ctx);
      const made = record.checkouts[name] as CheckoutRecord;
      const from =
        made.startedFrom === 'base'
          ? `from \`${made.base}\` at \`${made.baseCommit.slice(0, 7)}\``
          : 'continuing the branch';
      return `Checked out \`${name}\` in \`${name}/\` on branch \`${record.branch}\`, ${from}${already ? ' (already checked out)' : ''}`;
    });
  }

  async function listTool(ticket: Ticket) {
    const record = await load(ticket);
    const checkedOut = Object.keys(record.checkouts).map(
      (name) => `${name}/: checked out on ${record.branch}`,
    );
    return [...allowed, ...checkedOut].join('\n');
  }

  return {
    tools: workspaceTools({ acquire: acquireTool, list: listTool }),
    repositories,
    repositoryName,
    branchName,
    async checkout(ticket, name) {
      return info(await load(ticket), name);
    },
    prepare(ticket, ctx) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        const record = await load(ticket);
        await restore(ticket, record, ctx);
        for (const name of eager)
          if (!Object.hasOwn(record.checkouts, name)) await acquire(ticket, record, name, ctx);
        return {
          id: `git-${ticket.shortName}`,
          ...(cwd ? { cwd } : {}),
          env,
          describe: describe(record),
        };
      });
    },
    push(ticket, { repository, sandbox, signal }) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        const made = info(await load(ticket), repository);
        if (!made)
          throw new GitPushError(
            'no_checkout',
            `${repository} is not checked out; call workspace_acquire first`,
          );
        const file = bundlePath(ticket, repository);
        const transfer = `.fyllo/push-${repository}.bundle`;
        const result = await sandbox.exec(
          [
            'git',
            '-C',
            repository,
            'bundle',
            'create',
            `../${transfer}`,
            `refs/heads/${made.branch}`,
          ],
          { env, signal, timeoutMs: 120000 },
        );
        if (result.exitCode !== 0 || result.stopped)
          throw new GitPushError('fetch', result.output.slice(-500));
        try {
          await writeFile(file, await sandbox.readFile(transfer, { signal }));
          await run(sandbox, signal, ['rm', '-f', transfer]);
          return await lock(`mirror:${made.url}`, () =>
            pushBundle(made, ticket.shortName, file, signal),
          );
        } finally {
          await rm(file, { force: true });
        }
      });
    },
    release(ticket, mode) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        if (mode === 'keep') return;
        const record = await load(ticket);
        for (const { url } of Object.values(record.checkouts))
          await lock(`mirror:${url}`, () =>
            git(['update-ref', '-d', `refs/fyllo/push/${ticket.shortName}`], {
              cwd: mirrorPath(url),
            }),
          );
        await rm(recordPath(ticket), { force: true });
      });
    },
  };

  /** Fetches the branch from the checkout into a private ref of the mirror, then pushes it. */
  async function pushBundle(
    made: GitCheckoutInfo,
    shortName: string,
    bundleFile: string,
    signal: AbortSignal,
  ): Promise<GitPushResult> {
    const ap = await setup();
    const mirror = mirrorPath(made.url);
    const ref = `refs/fyllo/push/${shortName}`;
    try {
      await git(
        [
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          bundleFile,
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
    const credentials = await credentialsFor(made.url);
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
      repository: made.repository,
      url: made.url,
      branch: made.branch,
      commit,
      created: outcome?.flag === '*',
      upToDate: outcome?.flag === '=',
    };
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
function mirrorKey(url: string): string {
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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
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
