import type { TicketInfo } from '@fyllo-agent/core';
import type { Sandbox, SandboxBackend } from '@fyllo-agent/core/spi';
import {
  type ConnectionOpts,
  FileNotFoundError,
  Sandbox as RemoteSandbox,
  SandboxNotFoundError,
} from 'e2b';
import { serialized } from './credential-queue.js';
import { credentialsOn, recoverCredentials } from './credentials.js';
import { execInSandbox } from './exec.js';

export interface E2bSandboxOptions {
  /** The API key of E2B or of the compatible cloud. */
  apiKey: string;
  /** The template to start a Sandbox from. */
  template: string;
  /** The cloud's domain, without `https://`. Default: `e2b.app`. */
  domain?: string;
  /** How long a Sandbox runs after its last use before it pauses. Default: 5 minutes. */
  timeoutMs?: number;
  /** Both are off by default. temporaryFile puts the private key itself in the sandbox. */
  credentials?: { https?: 'egress'; ssh?: 'temporaryFile' };
}

/** The Sandbox root, relative to the template's working directory. */
const ROOT = 'work';

/** One cloud sandbox per Ticket, on E2B or a cloud compatible with the E2B SDK. */
export function e2bSandbox(options: E2bSandboxOptions): SandboxBackend {
  const { template, timeoutMs = 300_000, credentials } = options;
  const connection = { apiKey: options.apiKey, domain: options.domain ?? 'e2b.app' };

  // The Ticket's id in the metadata says which sandbox belongs to it, also after a restart. The
  // cloud's list shows a change only seconds later, so this process also remembers the ids.
  const known = new Map<string, string>();
  const metadataOf = ({ id }: TicketInfo) => ({ 'fyllo-ticket': id });
  const find = async (ticket: TicketInfo, signal?: AbortSignal) => {
    const id = known.get(ticket.id);
    if (id) return id;
    const query = { metadata: metadataOf(ticket) };
    const [found] = await RemoteSandbox.list({ ...connection, query }).nextItems({ signal });
    return found?.sandboxId;
  };

  const open = async (ticket: TicketInfo, signal: AbortSignal, id?: string) => {
    const existing =
      id &&
      (await RemoteSandbox.connect(id, { ...connection, timeoutMs, signal }).catch(whenDeleted));
    const remote =
      existing ||
      (await RemoteSandbox.create(template, {
        ...connection,
        timeoutMs,
        signal,
        metadata: metadataOf(ticket),
        lifecycle: { onTimeout: 'pause' },
      }));
    known.set(ticket.id, remote.sandboxId);
    if (existing) await recoverCredentials(remote, credentials);
    await remote.files.makeDir(ROOT, { signal });
    return sandboxOn(remote, timeoutMs, connection, credentials);
  };

  return {
    async acquire(ticket, signal) {
      const id = await find(ticket, signal);
      if (!id || (!credentials?.ssh && !credentials?.https)) return open(ticket, signal, id);
      const sandbox = await serialized(id, () => open(ticket, signal, id), signal);
      if (!sandbox) throw signal.reason;
      return sandbox;
    },
    async release(ticket, mode) {
      const id = await find(ticket);
      if (!id) return;
      if (mode === 'keep') {
        await serialized(id, () => RemoteSandbox.pause(id, connection).catch(whenDeleted));
        return;
      }
      await RemoteSandbox.kill(id, connection);
      known.delete(ticket.id);
    },
  };
}

/** The sandbox is gone: the list was stale, or a person or the cloud deleted it. */
function whenDeleted(error: unknown): undefined {
  if (!(error instanceof SandboxNotFoundError)) throw error;
}

function sandboxOn(
  remote: RemoteSandbox,
  timeoutMs: number,
  connection: ConnectionOpts,
  credentials: E2bSandboxOptions['credentials'],
): Sandbox {
  // A Worker can be idle for longer than `timeoutMs`, so each call first resumes the sandbox
  // when it is paused, and moves its time limit.
  const wake = (extraMs = 0, signal?: AbortSignal) =>
    remote.connect({ timeoutMs: timeoutMs + extraMs, signal });
  return {
    withCredentials: credentialsOn(remote, connection, credentials, wake),
    async exec(command, run) {
      await wake(run.timeoutMs);
      return execInSandbox(remote, command, `${ROOT}/${run.cwd ?? '.'}`, run);
    },
    async readFile(path, { signal } = {}) {
      await wake();
      try {
        return await remote.files.read(`${ROOT}/${path}`, { format: 'bytes', signal });
      } catch (e) {
        if (e instanceof FileNotFoundError) Object.assign(e, { code: 'ENOENT' });
        throw e;
      }
    },
    async writeFile(path, data, { signal } = {}) {
      await wake();
      await remote.files.write(`${ROOT}/${path}`, new Blob([new Uint8Array(data)]), { signal });
    },
  };
}
