import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  type Logger,
  PermanentError,
  silentLogger,
  type TicketInfo,
  type ToolDefinition,
} from '@fyllo-agent/core';
import type { Sandbox, SandboxExecResult } from '@fyllo-agent/core/spi';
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
  /** Shorthand: one repository, checked out at `prepare`. Exactly one of `repository` and `repositories`. */
  repository?: string | GitRepository;
  /** The allowlist, by name. Names match `^[a-z0-9][a-z0-9._-]{0,63}$`. */
  repositories?: Record<string, GitRepository>;
  /** Allowlist names to check out at `prepare`. Default: none (with `repository`: that one). */
  checkout?: string[];
  /** Unchanged: host-side credentials per URL, called for every fetch and push. */
  credentials?(url: string): GitCredentials | undefined | Promise<GitCredentials | undefined>;
  log?: Logger;
}

export type GitRepositoryErrorCode = 'unknown_repository' | 'repository_required';
export class GitRepositoryError extends Error {
  override readonly name = 'GitRepositoryError';
  readonly code: GitRepositoryErrorCode;
  constructor(code: GitRepositoryErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
export interface GitWorkspace extends SandboxedWorkspace {
  readonly tools: ToolDefinition[];
  /** The normalized allowlist. */
  readonly repositories: Readonly<Record<string, Readonly<GitRepository>>>;
  branchName(ticket: Pick<TicketInfo, 'shortName'>): string;
  /**
   * The allowlist name a tool means: `name` when it is in the allowlist; with `name` omitted,
   * the only entry. Throws `GitRepositoryError`: `unknown_repository`, or `repository_required`
   * when `name` is omitted and the allowlist has more than one entry.
   */
  repositoryName(name: string | undefined): string;
  /** A checkout's record, or `undefined` when the Ticket has none for `repository`. No Sandbox access. */
  checkout(
    ticket: Pick<TicketInfo, 'shortName'>,
    repository: string,
  ): Promise<GitCheckoutInfo | undefined>;
  /** Every recorded checkout of the Ticket, by name. No Sandbox access. */
  checkouts(ticket: Pick<TicketInfo, 'shortName'>): Promise<Record<string, GitCheckoutInfo>>;
  /** Host-side push of the Ticket's branch in one checkout (4.7). Throws `GitPushError`. */
  push(
    ticket: Pick<TicketInfo, 'id' | 'shortName'>,
    options: { repository: string; sandbox: Sandbox; signal: AbortSignal },
  ): Promise<GitPushResult>;
}

export interface GitCheckoutInfo {
  repository: string;
  /** In the Sandbox, relative to its root: `<name>`. */
  path: string;
  url: string;
  base: string;
  baseCommit: string;
  branch: string;
  startedFrom: 'base' | 'branch';
  state: 'acquiring' | 'ready' | 'lost';
}

interface TicketRecord {
  version: 1;
  /** `fyllo/<shortName>`. */
  branch: string;
  checkouts: Record<string, CheckoutRecord>; // by allowlist name
  /** Every recorded loss, oldest first. Never cleared while the Ticket lives. */
  losses: LossRecord[];
}

interface CheckoutRecord {
  url: string;
  base: string; // resolved branch, tag or commit name
  baseKind: 'branch' | 'tag' | 'commit'; // decides which base ref the checkout gets
  baseCommit: string; // what `base` was at the first checkout; kept across rebuilds
  startedFrom: 'base' | 'branch';
  startCommit: string; // the commit the current checkout was made from
  acquisition: string; // random id, also in the ownership marker
  /**
   * `acquiring`: the intent is saved; the checkout may or may not be in place yet.
   * `ready`: in place and recorded. `lost`: was ready, then found missing; a rebuild is due.
   */
  state: 'acquiring' | 'ready' | 'lost';
  acquiredAt?: string; // ISO time, set when it becomes ready
}

interface LossRecord {
  at: string; // ISO time
  repositories: { name: string; lastKnownCommit: string }[];
}

type Context = { sandbox: Sandbox; signal: AbortSignal };
type Ticket = Pick<TicketInfo, 'shortName'>;
type Status = 'present' | 'foreign' | 'missing';
const env = {
  GIT_AUTHOR_NAME: 'Fyllo',
  GIT_AUTHOR_EMAIL: 'fyllo@localhost',
  GIT_COMMITTER_NAME: 'Fyllo',
  GIT_COMMITTER_EMAIL: 'fyllo@localhost',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
};
const nonce = () => randomBytes(12).toString('hex');
const marker = (name: string) => `${name}/.git/fyllo-checkout.json`;
const failure = (command: string, result: SandboxExecResult) =>
  new Error(
    `${command} failed (${result.stopped ?? result.exitCode}): ${result.output.slice(-500)}`,
  );

async function verify(
  name: string,
  entry: CheckoutRecord | undefined,
  { sandbox, signal }: Context,
): Promise<Status> {
  let bytes: Uint8Array;
  try {
    bytes = await sandbox.readFile(marker(name), { signal });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const probe = await sandbox.exec(['test', '-e', name], { signal, timeoutMs: 10000 });
    if (!probe.stopped && probe.exitCode === 0) return 'foreign';
    if (!probe.stopped && probe.exitCode === 1) return 'missing';
    throw failure('test', probe);
  }
  try {
    return entry && JSON.parse(Buffer.from(bytes).toString()).acquisition === entry.acquisition
      ? 'present'
      : 'foreign';
  } catch {
    return 'foreign';
  }
}

function info(record: TicketRecord, repository: string): GitCheckoutInfo | undefined {
  const entry = record.checkouts[repository];
  if (!Object.hasOwn(record.checkouts, repository) || !entry) return;
  const { url, base, baseCommit, startedFrom, state } = entry;
  return {
    repository,
    path: repository,
    branch: record.branch,
    url,
    base,
    baseCommit,
    startedFrom,
    state,
  };
}

export function gitWorkspace(options: GitWorkspaceOptions): GitWorkspace {
  if ((options.repository === undefined) === (options.repositories === undefined))
    throw new Error('gitWorkspace: set exactly one of repository and repositories');
  let repositories: Record<string, GitRepository>;
  let eager: string[];
  if (options.repository !== undefined) {
    const repo =
      typeof options.repository === 'string' ? { url: options.repository } : options.repository;
    const name =
      basename(repo.url, '.git')
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '-')
        .replace(/^[^a-z0-9]+/, '') || 'repo';
    repositories = { [name]: repo };
    eager = [name];
  } else {
    repositories = options.repositories as Record<string, GitRepository>;
    eager = options.checkout ?? [];
  }
  const names = Object.keys(repositories);
  if (!names.length) throw new Error('gitWorkspace: repositories must not be empty');
  for (const name of names)
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name))
      throw new Error(`gitWorkspace: invalid repository name '${name}'`);
  for (const name of eager)
    if (!names.includes(name)) throw new Error(`gitWorkspace: unknown checkout '${name}'`);
  const only = names.length === 1 ? names[0] : undefined;
  const cwd = only && eager.includes(only) ? only : undefined;
  function repositoryName(name: string | undefined) {
    if (name === undefined) {
      if (only) return only;
      throw new GitRepositoryError(
        'repository_required',
        `Specify a repository: ${names.join(', ')}`,
      );
    }
    if (!names.includes(name))
      throw new GitRepositoryError(
        'unknown_repository',
        `Unknown repository '${name}'. Choose from: ${names.join(', ')}`,
      );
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
  const bundlePath = (t: Ticket, name: string) =>
    join(tmp, `${t.shortName}-${name}-${nonce()}.bundle`);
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
      return { version: 1, branch: branchName(ticket), checkouts: {}, losses: [] };
    }
  }
  async function save(ticket: Ticket, record: TicketRecord) {
    const path = recordPath(ticket);
    const pending = `${path}.tmp-${nonce()}`;
    await writeFile(pending, JSON.stringify(record));
    await rename(pending, path);
  }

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

    if (existing) {
      const { base, baseCommit, baseKind } = existing;
      return { mirror, base, baseCommit, baseKind };
    }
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

  // Persist the intent before any checkout can appear under its final name.
  async function bundle(
    ticket: Ticket,
    record: TicketRecord,
    name: string,
    file: string,
    signal: AbortSignal,
  ) {
    const existing = Object.hasOwn(record.checkouts, name) ? record.checkouts[name] : undefined;
    const repository = repositories[name] as GitRepository;
    const url = existing?.url ?? repository.url;
    return lock(`mirror:${url}`, async () => {
      const { mirror, base, baseKind, baseCommit } = await fetchMirror(
        { url, base: repository.base },
        existing,
        signal,
      );
      const branchTip = await commitOf(mirror, `refs/heads/${record.branch}`);
      const entry: CheckoutRecord = {
        url,
        base,
        baseKind,
        baseCommit,
        startedFrom: branchTip ? 'branch' : 'base',
        startCommit: branchTip ?? baseCommit,
        acquisition: existing?.state === 'acquiring' ? existing.acquisition : nonce(),
        state: 'acquiring',
      };
      record.checkouts[name] = entry;
      await save(ticket, record);
      const start = `refs/fyllo/start/${ticket.shortName}`;
      const refs = [start];
      const specs = [`${start}:refs/fyllo/start`];
      if (baseKind === 'branch') {
        refs.push(`refs/heads/${base}`);
        specs.push(`refs/heads/${base}:refs/remotes/origin/${base}`);
      } else if (baseKind === 'tag') {
        refs.push(`refs/tags/${base}`);
        specs.push(`refs/tags/${base}:refs/tags/${base}`);
      }
      await git(['update-ref', start, entry.startCommit], { cwd: mirror, signal });
      try {
        await git(['bundle', 'create', file, ...refs], { cwd: mirror, signal });
      } finally {
        await git(['update-ref', '-d', start], { cwd: mirror });
      }
      return { entry, specs };
    });
  }

  async function acquire(
    ticket: Ticket,
    record: TicketRecord,
    name: string,
    ctx: Context,
  ): Promise<Status> {
    const { sandbox, signal } = ctx;
    const file = bundlePath(ticket, name);
    const dir = `.fyllo/tmp-${name}`;
    const transfer = `.fyllo/${name}.bundle`;
    const run = { signal, env, timeoutMs: 120000 };
    async function command(args: string[], cwd?: string) {
      const result = await sandbox.exec(args, { ...run, cwd });
      if (result.exitCode !== 0 || result.stopped) throw failure(args.join(' '), result);
    }
    try {
      const { entry, specs } = await bundle(ticket, record, name, file, signal);
      await command(['rm', '-rf', dir]);
      await sandbox.writeFile(transfer, await readFile(file), { signal });
      await command(['git', 'init', '--quiet', dir]);
      await command(['git', 'fetch', '--quiet', `../${name}.bundle`, ...specs], dir);
      await command(['git', 'checkout', '--quiet', '-B', record.branch, 'refs/fyllo/start'], dir);
      await command(['git', 'update-ref', '-d', 'refs/fyllo/start'], dir);
      await command(['git', 'remote', 'add', 'origin', entry.url], dir);
      await sandbox.writeFile(
        marker(dir),
        Buffer.from(
          JSON.stringify({
            repository: name,
            ticket: ticket.shortName,
            acquisition: entry.acquisition,
          }),
        ),
        { signal },
      );
      await command(['rm', '-f', transfer]);
      let status = await verify(name, entry, ctx);
      if (status === 'missing') {
        const moved = await sandbox.exec(['mv', dir, name], run);
        status = await verify(name, entry, ctx);
        if (status === 'missing') {
          if (moved.exitCode !== 0 || moved.stopped) throw failure('mv', moved);
          throw new Error(`Moved checkout ${name}/ could not be found`);
        }
      }
      if (status === 'present') {
        entry.state = 'ready';
        entry.acquiredAt = new Date().toISOString();
        await save(ticket, record);
      }
      return status;
    } finally {
      await rm(file, { force: true });
    }
  }

  async function inspect(record: TicketRecord, names: string[], ctx: Context) {
    const statuses = new Map<string, Status>();
    for (const name of names)
      statuses.set(
        name,
        await verify(
          name,
          Object.hasOwn(record.checkouts, name) ? record.checkouts[name] : undefined,
          ctx,
        ),
      );
    return statuses;
  }

  // Probe the whole batch before recording any loss. A failed probe proves nothing.
  async function reconcile(ticket: Ticket, record: TicketRecord, names: string[], ctx: Context) {
    const statuses = await inspect(record, names, ctx);
    const missing: LossRecord['repositories'] = [];
    let changed = false;
    for (const [name, status] of statuses) {
      const entry = record.checkouts[name];
      if (!Object.hasOwn(record.checkouts, name) || !entry) continue;
      if (status === 'present' && entry.state !== 'ready') {
        if (entry.state === 'acquiring') entry.acquiredAt = new Date().toISOString();
        entry.state = 'ready';
        changed = true;
      } else if (status === 'missing' && entry.state === 'ready') {
        const tip = await commitOf(mirrorPath(entry.url), `refs/heads/${record.branch}`);
        missing.push({ name, lastKnownCommit: tip ?? entry.startCommit });
        entry.state = 'lost';
        changed = true;
      }
    }
    if (missing.length) record.losses.push({ at: new Date().toISOString(), repositories: missing });
    if (changed) await save(ticket, record);
    return statuses;
  }

  const allowed = Object.entries(repositories).map(
    ([name, repo]) => `- ${name}: ${repo.about ?? repo.url}`,
  );
  function report(record: TicketRecord, statuses: Map<string, Status>) {
    const lines = record.losses.flatMap((loss) =>
      loss.repositories.map(
        ({ name, lastKnownCommit }) =>
          `\`${name}/\` was not found at ${loss.at}. Last known commit: \`${lastKnownCommit.slice(0, 7)}\`. If you moved the directory, check the new location for unpushed changes.`,
      ),
    );

    for (const [name, status] of statuses) {
      const entry = record.checkouts[name];
      if (entry)
        lines.push(
          `${name}/: ${status}, state: ${entry.state}, branch: ${record.branch}, start: ${entry.startCommit}`,
        );
      if (status === 'present' && entry?.state === 'ready')
        lines.push(`\`${name}/\` is ready. This checkout started at \`${entry.startCommit}\`.`);
      if (status === 'foreign')
        lines.push(
          `\`${name}/\` exists but is not this Ticket's checkout (its ownership marker is missing or different). Nothing in it was changed. Pushing from it is refused. Move it aside and call workspace_acquire to check the repository out again, or ask a person to inspect it.`,
        );
    }
    return lines;
  }

  function describe(record: TicketRecord, statuses: Map<string, Status>) {
    const ready = [...statuses]
      .filter(([name, status]) => status === 'present' && record.checkouts[name]?.state === 'ready')
      .map(([name]) => name);
    const made = cwd && ready.includes(cwd) ? info(record, cwd) : undefined;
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
        `Checked out now: ${ready.join(', ') || 'none'}. workspace_repositories shows the current state.`,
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
      ...report(record, statuses),
    ].join('\n');
  }

  function acquireTool(ticket: Ticket, ctx: Context, requested?: string) {
    return lock(`ticket:${ticket.shortName}`, async () => {
      const name = repositoryName(requested);
      const record = await load(ticket);
      const statuses = await reconcile(ticket, record, [name], ctx);
      const status = statuses.get(name);
      const result = status === 'missing' ? await acquire(ticket, record, name, ctx) : status;
      if (result === 'foreign')
        throw new Error(
          `\`${name}/\` already exists and is not this Ticket's checkout. Move or remove it, then call workspace_acquire again.`,
        );
      const made = record.checkouts[name] as CheckoutRecord;
      const from =
        made.startedFrom === 'base'
          ? `from \`${made.base}\` at \`${made.baseCommit.slice(0, 7)}\``
          : 'continuing the branch';
      return `Checked out \`${name}\` in \`${name}/\` on branch \`${record.branch}\`, ${from}${status === 'present' ? ' (already checked out)' : ''}`;
    });
  }

  async function listTool(ticket: Ticket, ctx: Context) {
    const record = await load(ticket);
    const statuses = await inspect(record, Object.keys(record.checkouts), ctx);
    return [...allowed, ...report(record, statuses)].join('\n');
  }
  async function checkout(ticket: Ticket, name: string) {
    return info(await load(ticket), name);
  }
  async function checkouts(ticket: Ticket) {
    const record = await load(ticket);
    return Object.fromEntries(
      Object.keys(record.checkouts).map((name) => [name, info(record, name) as GitCheckoutInfo]),
    );
  }
  return {
    tools: workspaceTools({ acquire: acquireTool, list: listTool }),
    repositories,
    repositoryName,
    branchName,
    checkout,
    checkouts,
    prepare(ticket, ctx) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        const record = await load(ticket);
        const statuses = await reconcile(ticket, record, Object.keys(record.checkouts), ctx);
        for (const [name, status] of statuses) {
          if (status === 'missing') statuses.set(name, await acquire(ticket, record, name, ctx));
        }
        for (const name of eager) {
          if (statuses.has(name)) continue;
          const status = await verify(name, undefined, ctx);
          statuses.set(
            name,
            status === 'missing' ? await acquire(ticket, record, name, ctx) : status,
          );
        }
        return {
          id: `git-${ticket.shortName}`,
          ...(cwd ? { cwd } : {}),
          env,
          describe: describe(record, statuses),
        };
      });
    },
    push(ticket, { repository, sandbox, signal }) {
      return lock(`ticket:${ticket.shortName}`, async () => {
        const record = await load(ticket);
        const statuses = await reconcile(ticket, record, [repository], { sandbox, signal });
        const made = info(record, repository);
        if (made?.state !== 'ready' || statuses.get(repository) !== 'present') {
          throw new GitPushError(
            'no_checkout',
            statuses.get(repository) === 'foreign'
              ? `${repository}/ is not this Ticket's checkout (its ownership marker is missing or different); nothing was pushed`
              : `${repository}/ was not found; call workspace_acquire to check it out again`,
          );
        }
        const file = bundlePath(ticket, repository);
        const transfer = `.fyllo/push-${repository}.bundle`;
        const run = { env, signal, timeoutMs: 120000 };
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
          run,
        );
        if (result.exitCode !== 0 || result.stopped)
          throw new GitPushError('fetch', result.output.slice(-500));
        try {
          await writeFile(file, await sandbox.readFile(transfer, { signal }));
          await sandbox.exec(['rm', '-f', transfer], run);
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
        for (const { url } of Object.values(record.checkouts)) {
          await lock(`mirror:${url}`, () =>
            git(['update-ref', '-d', `refs/fyllo/push/${ticket.shortName}`], {
              cwd: mirrorPath(url),
            }).catch(() => {}),
          );
        }
        await rm(recordPath(ticket), { force: true });
        if (await exists(tmp))
          for (const file of await readdir(tmp)) {
            if (file.startsWith(`${ticket.shortName}-`)) await rm(join(tmp, file), { force: true });
          }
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
