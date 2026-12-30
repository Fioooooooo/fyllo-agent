import { PermanentError, type TicketInfo, TransientError } from '@fyllo-agent/core';
import type { SandboxedWorkspace } from '@fyllo-agent/core/spi';
import { timeoutMs } from './command.js';
import type { GitCredentials } from './credentials.js';
import { segment } from './input.js';
import { workspaceTools } from './tools.js';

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

function checkPlan({ repositories }: GitPlan) {
  if (!Object.keys(repositories).length) throw new PermanentError('No repositories configured.');
  for (const [name, { url, depth = 1, credentials }] of Object.entries(repositories)) {
    if (!segment(name))
      throw new PermanentError('Expected a single directory name per repository.');
    if (!Number.isInteger(depth) || depth < 1)
      throw new PermanentError(`Invalid depth for ${name}: expected a positive integer.`);
    const parsed = URL.parse(url);
    if (
      !url.trim() ||
      parsed?.password ||
      (parsed?.username && ['https:', 'http:'].includes(parsed.protocol)) ||
      ((credentials?.type === 'https' || /^https?:/i.test(url)) && !parsed?.host)
    )
      throw new PermanentError(`Expected a Git URL without credentials for ${name}.`);
  }
  return repositories;
}

export type Enqueue = <T>(
  id: string,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
) => Promise<T>;

export function gitWorkspace(options: GitWorkspaceOptions): SandboxedWorkspace {
  // The first entry owns the sandbox until its entire operation (including cleanup) settles.
  const queues = new Map<string, Set<() => void>>();
  const enqueue: Enqueue = (id, signal, work) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const queue = queues.get(id) ?? new Set<() => void>();
      const cancel = () => {
        queue.delete(start);
        reject(signal?.reason);
      };
      const start = () => {
        signal?.removeEventListener('abort', cancel);
        void work()
          .then(resolve, reject)
          .finally(() => {
            queue.delete(start);
            const next = queue.values().next().value;
            if (next) next();
            else queues.delete(id);
          });
      };
      queue.add(start);
      if (queue.size === 1) {
        queues.set(id, queue);
        start();
      } else signal?.addEventListener('abort', cancel, { once: true });
    });

  async function repositories(ticket: TicketInfo, signal: AbortSignal) {
    let plan: GitPlan;
    try {
      plan = await options.resolve(ticket, { signal });
    } catch (error) {
      // Resolver diagnostics can contain the application's credentials.
      const Failure = error instanceof PermanentError ? PermanentError : TransientError;
      throw new Failure('Could not resolve Git repositories.', { cause: error });
    }
    signal.throwIfAborted();
    return checkPlan(plan);
  }

  return {
    tools: workspaceTools(enqueue, repositories),
    prepare(ticket, { sandbox, signal }) {
      return enqueue(ticket.id, signal, async () => {
        const names = Object.keys(await repositories(ticket, signal));
        const result = await sandbox
          .exec(['mkdir', '-p', 'repos'], { signal, timeoutMs })
          .catch((cause) => {
            throw new TransientError('Cannot create repos/ in the sandbox.', { cause });
          });
        signal.throwIfAborted();
        if (result.stopped || result.signal || result.exitCode !== 0)
          throw new Error(
            `Cannot prepare repos/: ${result.stopped ?? result.signal ?? result.exitCode}.`,
          );
        return {
          id: ticket.id,
          cwd: 'repos',
          env: {},
          describe: `Working directory: repos/\nRepositories: ${names.join(', ')}\nUse workspace_git to clone on demand. Inspect directories and Git status with workspace_exec.`,
        };
      });
    },
    release(ticket) {
      return enqueue(ticket.id, undefined, async () => {});
    },
  };
}
