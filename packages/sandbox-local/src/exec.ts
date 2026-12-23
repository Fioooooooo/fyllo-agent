import { spawn } from 'node:child_process';
import type { SandboxExecOptions, SandboxExecResult } from '@fyllo-agent/core/spi';

/** Output kept per command; beyond it, the middle is cut. */
export const SANDBOX_OUTPUT_MAX = 200_000;

/** After SIGTERM at the time limit, how long before SIGKILL. */
const KILL_GRACE_MS = 2000;

/**
 * Runs an argument vector on the host in its own process group, with exactly `env` (never this
 * process's environment, which holds the engine's secrets). At the time limit or on abort the
 * whole group gets SIGTERM, then SIGKILL. When the shell exits, what it left running in the
 * background is killed too, so nothing outlives the call.
 */
export function execOnHost(
  command: readonly string[],
  where: { cwd: string; env: Record<string, string> },
  run: SandboxExecOptions,
): Promise<SandboxExecResult> {
  const child = spawn(command[0] as string, command.slice(1), {
    cwd: where.cwd,
    env: where.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, sig);
    } catch {
      // The group is gone.
    }
  };

  // Collect the output, enforce the time limit and the abort, and report how it ended.
  // Output kept: half from the start, half from the end.
  const started = Date.now();
  const output = new BoundedText(SANDBOX_OUTPUT_MAX);
  return new Promise((resolve) => {
    let stopped: SandboxExecResult['stopped'];
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (why: 'timeout' | 'aborted') => {
      if (stopped) return;
      stopped = why;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => stop('timeout'), run.timeoutMs);
    const onAbort = () => stop('aborted');
    if (run.signal.aborted) onAbort();
    else run.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8').on('data', (s: string) => output.add(s));
    child.stderr?.setEncoding('utf8').on('data', (s: string) => output.add(s));

    let finished = false;
    const finish = (exitCode: number | null, signal: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      run.signal.removeEventListener('abort', onAbort);
      // Background processes keep the pipes open: end them with the command.
      killGroup('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode,
        signal,
        durationMs: Date.now() - started,
        ...(stopped ? { stopped } : {}),
        output: output.text(),
        totalChars: output.total,
      });
    };
    child.on('error', (e) => {
      output.add(`${e.message}\n`);
      finish(127, null);
    });
    // `exit`, not `close`: a background process may hold the pipes after the shell is done.
    // Give the pipes a moment to deliver what the shell wrote last.
    child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 50));
  });
}

/** Text that keeps its first and last `max / 2` characters. */
export class BoundedText {
  private head = '';
  private tail = '';
  total = 0;
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  add(s: string): void {
    if (s === '') return;
    this.total += s.length;
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = s.slice(0, half - this.head.length);
      this.head += take;
      s = s.slice(take.length);
    }
    if (s) this.tail = (this.tail + s).slice(-half);
  }

  text(): string {
    const kept = this.head.length + this.tail.length;
    if (kept >= this.total) return this.head + this.tail;
    return `${this.head}\n… (${this.total - kept} characters cut) …\n${this.tail}`;
  }
}
