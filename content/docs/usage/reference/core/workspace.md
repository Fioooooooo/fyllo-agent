# Workspaces and Sandbox

[Core reference](../core.md) · `@fyllo-agent/core/spi`

`withSandbox` composes a `SandboxBackend` (such as [`localSandbox`](../sandbox-local.md)) with a `SandboxedWorkspace`. A provider can also return a handle without a Sandbox.

## Workspaces

Guide: [Giving workers tools, Workspaces](../../giving-workers-tools.md#workspaces).

Import `WorkspaceProvider`, `WorkspaceHandle` and `WorkspaceReleaseMode` from `@fyllo-agent/core/spi`.

```ts
interface WorkspaceProvider {
  readonly kind: string;                    // what a playbook's `workspace` names; unique
  readonly tools?: ToolDefinition[];        // every worker with this workspace gets them
  prepare(ticket: TicketInfo, signal: AbortSignal): Promise<WorkspaceHandle>;   // idempotent per ticket
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;       // idempotent; also when never prepared
}

type WorkspaceReleaseMode = 'keep' | 'destroy';

interface WorkspaceHandle {
  id: string;                    // stable per ticket
  sandbox?: Sandbox;                 // cwd is relative to its root when present
  cwd?: string;                  // the working directory of its tools
  env: Record<string, string>;   // non-secret variables only
  describe: string;              // Markdown, shown to the worker as its system prompt's `# Workspace` section
}
```

`prepare` runs as the effect `prepare_workspace` when a ticket is accepted or resumed, and again in every `launch`. `release` runs as `release_workspace` when the ticket ends, after its last turn: `destroy` for `done`, `dropped` and `closed`, `keep` for `failed` and `stopped`. Use one provider per kind. `createFyllo` does not validate kinds: the last provider for a repeated kind wins. A missing provider causes a `PermanentError` when the engine tries to prepare the Workspace. `SessionSpec.workspace` carries the handle to the runtime.

## Sandbox

Import these types from `@fyllo-agent/core/spi`. A Workspace hands the same Sandbox to the session and tools (`ctx.workspace?.sandbox`). Core stores only the handle's id and cwd, never the Sandbox.

```ts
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
```

### Credentials for one operation

Import `CredentialRequest`, `CredentialBinding` and `CredentialResult` from `@fyllo-agent/core/spi`. For anonymous access, call `exec` directly. For authenticated access, check for `sandbox.withCredentials` first. [E2B](../sandbox-e2b.md#credentials) requires explicit opt-in. [Local Sandbox](../sandbox-local.md) does not implement this method.

Build the request on the host from application settings, not Worker input. Pass an HTTPS URL's `origin`, not a repository path. For SSH, `auth.path` is on the host. Use the returned `identityFile` only for that command, with `ssh -i` and host key verification.

This host tool checks a configured Git remote. The template needs Git. Set `gitUsername` and `gitPassword` in the application's [secrets](../../giving-workers-tools.md#secrets).

```ts
// check-remote.ts
import type { ToolContext, ToolResult } from '@fyllo-agent/core';

export async function checkRemote({ workspace, secrets, signal }: ToolContext): Promise<ToolResult> {
  const sandbox = workspace?.sandbox;
  if (!sandbox?.withCredentials) return { text: 'Sandbox credentials unavailable', isError: true };
  const url = new URL('https://git.example.com/team/app.git');
  const username = await secrets.get('gitUsername');
  const password = await secrets.get('gitPassword');
  const { operation, cleanup } = await sandbox.withCredentials(
    { type: 'https', origin: url.origin, auth: { type: 'basic', username, password } },
    { signal },
    binding => sandbox.exec(
      ['git', '--config-env=http.extraHeader=HEADER', 'ls-remote', url.href, 'HEAD'],
      { env: { HEADER: 'Authorization: ' + binding.authorization, GIT_TERMINAL_PROMPT: '0' },
        signal, timeoutMs: 30_000 },
    ),
  );
  const ok = operation.status === 'returned' && !operation.value.stopped &&
    !operation.value.signal && operation.value.exitCode === 0;
  const text = operation.status === 'notStarted' ? 'Check did not start'
    : operation.status === 'threw' ? 'Check outcome unknown'
    : ok ? 'Remote reachable' : 'Check failed';
  if (cleanup.status === 'failed') return { text: text + '; credential cleanup failed', isError: true };
  return { text, isError: !ok };
}
```

- **Scope:** await the command inside `use`. Pass it the same signal. Never retain or return the binding. Requests on the same Sandbox queue through cleanup, even across handles. Do not nest them. Ordinary commands inherit no binding.
- **Operation:** `notStarted` means no callback (including cancellation while waiting or preparing). `returned` preserves the value, including failed command results. `threw` preserves the original error; the command may have run. Check the remote before repeating a write.
- **Cleanup:** `completed` means cleanup finished or nothing needed cleaning. On `failed`, access may remain. Decide whether to keep using the Sandbox. Cleanup never retries the operation. A host crash can leave resources behind.
- **Disclosure:** keep requests, bindings, temporary paths and raw errors out of logs, tool results and Workspace handles. Sanitize before throwing: the framework can log errors before redacting results.

### Backends and Sandboxed Workspaces

Import `SandboxBackend`, `SandboxedWorkspace` and `SandboxedHandle` from `@fyllo-agent/core/spi`, and `withSandbox` from `@fyllo-agent/core`.

```ts
/** Creates and releases one Sandbox per Ticket: local, a container, a remote machine. */
export interface SandboxBackend {
  /** The Ticket's Sandbox: the existing one, or a new, empty one. Idempotent per Ticket. */
  acquire(ticket: TicketInfo, signal: AbortSignal): Promise<Sandbox>;
  /**
   * The Ticket ended. `destroy`: remove the Sandbox and everything in it. `keep`: stop what
   * runs, keep the contents for a person. Idempotent, and succeeds for a Ticket that never
   * had a Sandbox.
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
  /**
   * Releases host-side state only (records, temporary files). It gets no Sandbox: the backend
   * cleans up everything inside it. Idempotent; succeeds for a Ticket never prepared.
   */
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;
}

/** A WorkspaceProvider: `workspace` inside a Sandbox from `backend`. From `@fyllo-agent/core`. */
export function withSandbox(
  backend: SandboxBackend,
  workspace: SandboxedWorkspace,
  options: { kind: string },
): WorkspaceProvider;
```

### Composition

- **Order:** acquire before the inner `prepare`; the inner `release` before the backend's.
- **Errors propagate unchanged.** A `PermanentError` parks the effect; anything else retries (dispatcher rules).
- **A failed inner `prepare` after a successful `acquire`** leaves the Sandbox in place. The next `prepare` acquires it again, and the inner Workspace continues from its record and what it verifies.
- **No state of its own.** `withSandbox` keeps nothing between calls.
- **Concurrency:** the engine runs `prepare` and `release` effects for one Ticket on the same order key, one at a time. Backends and Workspaces must still be idempotent.

### Execution and filesystem semantics (the contract every backend meets)

1. **Root and paths.** Each Sandbox has a root. `cwd` and file paths are POSIX paths relative to it. Backends need not refuse other paths: commands may use any path anyway.
2. **No shell.** `exec(['git', 'status'])` runs `git` directly. A shell line is `['sh', '-c', line]`.
3. **Environment.** A command gets the backend's base environment plus `options.env` (the caller wins on conflicts). Never the engine's environment, which holds secrets. `localSandbox`'s base: `PATH`, `HOME` (a per-Ticket directory outside the root), `LANG=C.UTF-8`, `TERM=dumb`.
4. **Output.** stdout and stderr interleaved, decoded as UTF-8 (invalid bytes replaced). Beyond the backend's limit (`SANDBOX_OUTPUT_MAX` for `localSandbox`), the first and last halves are kept with `\n… (<n> characters cut) …\n` between. `totalChars` counts everything.
5. **Nothing outlives a call.** When `exec` resolves, the command and everything it started have ended. Background processes are killed when the command exits.
6. **Time limit and abort.** At `timeoutMs`, or when `signal` aborts, the command and everything it started are stopped; the result has `stopped: 'timeout'` or `'aborted'`. `exec` resolves; it does not reject. `localSandbox`: `SIGTERM` to the process group, `SIGKILL` 2 s later.
7. **Start failure.** A command that can't be started (no such program) resolves with `exitCode: 127` and the error in `output`.
8. **Files.** `readFile` returns the whole file as bytes, in memory; a missing file rejects with `code === 'ENOENT'`. `writeFile` creates missing parent directories and replaces an existing file.
9. **Signals on file operations** are honored where the backend can; `localSandbox` may ignore them.
10. **Lifecycle.** `acquire` is idempotent per Ticket; with no Sandbox for the Ticket it creates an empty one. `release('destroy')` removes everything inside the Sandbox; `release('keep')` stops what runs and keeps the contents; both are idempotent and succeed for a Ticket that never had one. After `destroy`, the next `acquire` returns an empty Sandbox.

