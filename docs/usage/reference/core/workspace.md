# Workspaces and Sandbox

[Core reference](../core.md) · `@fyllo-agent/core/spi`

The [Sandbox adapter](../sandbox.md) composes a backend with a Workspace. A provider can also return a handle without a Sandbox.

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

`prepare` runs as the effect `prepare_workspace` when a ticket is accepted or resumed, and again in every `launch`. `release` runs as `release_workspace` when the ticket ends, after its last turn: `destroy` for `done`, `dropped` and `closed`, `keep` for `failed` and `stopped`. Use one provider per kind. `createFramework` does not validate kinds: the last provider for a repeated kind wins. A missing provider causes a `PermanentError` when the engine tries to prepare the Workspace. Tool name conflicts are [checked separately](playbooks.md). `SessionSpec.workspace` carries the handle to the runtime.

## Sandbox

Import these types from `@fyllo-agent/core/spi`. A Workspace hands the same Sandbox to the session and tools (`ctx.workspace?.sandbox`). Core stores only the handle's id and cwd, never the Sandbox.

```ts
/**
 * Where a Workspace's commands and file operations run: the host, a container, a remote
 * machine (design 02, "Sandbox"). Paths are POSIX paths relative to the Sandbox's root. A
 * Sandbox holds no credentials. Core never creates, reconnects or releases one: a Workspace
 * (through `withSandbox` in `@fyllo-agent/sandbox`) does, and hands it out on its handle.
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
