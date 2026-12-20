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
