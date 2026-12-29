import type { TicketInfo } from '../domain/ticket.js';
import type { ToolDefinition } from './tools.js';
import type { WorkspaceHandle, WorkspaceProvider, WorkspaceReleaseMode } from './workspace.js';

/**
 * Where a Workspace's commands and file operations run: the host, a container, a remote
 * machine (design 02, "Sandbox"). File operations use POSIX paths relative to the root.
 * A `SandboxBackend` creates and releases it; `withSandbox` hands it
 * to a `SandboxedWorkspace` and puts it on the Workspace's handle.
 */
export interface Sandbox {
  /**
   * Runs `command[0]` with arguments `command[1..]`, with no shell (pass `['sh', '-c', line]`
   * for one). Resolves when the command and everything it started have ended; never rejects
   * for the command's own failure.
   */
  exec(command: readonly string[], options: SandboxExecOptions): Promise<SandboxExecResult>;
  /** The file's bytes. Rejects with an error whose `code` is `'ENOENT'` when it doesn't exist. */
  readFile(path: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  /** Creates or replaces the file, creating missing parent directories. */
  writeFile(path: string, data: Uint8Array, options?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Opt-in, one operation at a time per Sandbox. Await the command inside `use`; never
   * retain the binding or nest calls on the same Sandbox. Check both results.
   */
  withCredentials?<R extends CredentialRequest, T>(
    request: R,
    options: { signal: AbortSignal },
    use: (binding: Extract<CredentialBinding, { type: R['type'] }>) => Promise<T>,
  ): Promise<CredentialResult<T>>;
}

/** From the host application, never from the model. The private key path is on the host. */
export type CredentialRequest =
  | {
      type: 'https';
      origin: string;
      auth: { type: 'basic'; username: string; password: string };
    }
  | { type: 'ssh'; auth: { type: 'privateKey'; path: string } };

/** The complete Authorization value, or an absolute path inside the Sandbox. */
export type CredentialBinding =
  | { type: 'https'; authorization: string }
  | { type: 'ssh'; identityFile: string };

/**
 * `notStarted`: the callback never ran. `returned`: check the value for command failure.
 * `threw`: the command may have run; verify the outcome before retrying a write.
 * A failed cleanup can leave access active, regardless of the operation's outcome.
 * Errors and their causes are for the host only. Never log or return them verbatim.
 */
export interface CredentialResult<T> {
  operation:
    | { status: 'notStarted'; error: unknown }
    | { status: 'returned'; value: T }
    | { status: 'threw'; error: unknown };
  cleanup: { status: 'completed' } | { status: 'failed'; error: Error };
}

export interface SandboxExecOptions {
  /** Relative to the Sandbox's root. Default: the root. */
  cwd?: string;
  /** Added to the Sandbox's base environment (never the engine's environment). */
  env?: Record<string, string>;
  /** At the limit the command and everything it started are stopped. */
  timeoutMs: number;
  /** Aborting stops the command and everything it started. */
  signal: AbortSignal;
}

export interface SandboxExecResult {
  /** `null` when a signal ended it. `127` when the command could not be started. */
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** `timeout` at the time limit, `aborted` when the signal aborted it. */
  stopped?: 'timeout' | 'aborted';
  /** stdout and stderr interleaved, as UTF-8 text, cut in the middle beyond the backend's limit. */
  output: string;
  /** The output's whole length in characters, also the part that was cut. */
  totalChars: number;
}

/** Creates and releases one Sandbox per Ticket: on the host, in a container, on a remote machine. */
export interface SandboxBackend {
  /**
   * The Ticket's Sandbox: the existing one, or a new, empty one when there is none. Idempotent
   * per Ticket.
   */
  acquire(ticket: TicketInfo, signal: AbortSignal): Promise<Sandbox>;
  /**
   * The Ticket ended. `destroy`: remove the Sandbox and everything in it. `keep`: keep the
   * contents for a person. Idempotent, and succeeds for a Ticket that never had a Sandbox.
   */
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;
}

/** What a SandboxedWorkspace returns; `withSandbox` adds the Sandbox. */
export type SandboxedHandle = Omit<WorkspaceHandle, 'sandbox'>;

/** A Workspace that works inside a Sandbox it is given. */
export interface SandboxedWorkspace {
  /** Tools every worker with this Workspace gets. They act on `ctx.workspace.sandbox`. */
  readonly tools?: ToolDefinition[];
  /**
   * Makes the Ticket's Workspace ready inside `sandbox`. Idempotent per Ticket; called before
   * every launch. The Sandbox may be a new one that lacks what this Workspace put there before.
   */
  prepare(
    ticket: TicketInfo,
    context: { sandbox: Sandbox; signal: AbortSignal },
  ): Promise<SandboxedHandle>;
  /** Releases host-side state only; the backend cleans up the Sandbox. Idempotent. */
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;
}

/**
 * A WorkspaceProvider from a backend and a Workspace: acquire the Sandbox before the
 * Workspace's `prepare`; release the Workspace before the backend.
 */
export function withSandbox(
  backend: SandboxBackend,
  workspace: SandboxedWorkspace,
  { kind }: { kind: string },
): WorkspaceProvider {
  return {
    kind,
    ...(workspace.tools ? { tools: workspace.tools } : {}),
    async prepare(ticket, signal) {
      const sandbox = await backend.acquire(ticket, signal);
      const handle = await workspace.prepare(ticket, { sandbox, signal });
      return { ...handle, sandbox };
    },
    async release(ticket, mode) {
      await workspace.release(ticket, mode);
      await backend.release(ticket, mode);
    },
  };
}
