import { type ChildProcess, spawn } from 'node:child_process';

export interface ExecResult {
  /** `null` when a signal ended it. */
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** `timeout` at the time limit, `aborted` when the turn was interrupted. */
  stopped?: 'timeout' | 'aborted';
  /** stdout and stderr interleaved, cut in the middle beyond `maxChars`. */
  output: string;
  /** The output's whole length, also the part that was cut. */
  totalChars: number;
}

export interface ExecRun {
  timeoutMs: number;
  signal: AbortSignal;
  /** Output kept: half from the start, half from the end. */
  maxChars: number;
}

/** After SIGTERM at the time limit, how long before SIGKILL. */
const KILL_GRACE_MS = 2000;

/**
 * Runs `sh -c command` on the host in its own process group, with exactly `env` (never this
 * process's environment, which holds the engine's secrets). At the time limit or on abort the
 * whole group gets SIGTERM, then SIGKILL. When the shell exits, what it left running in the
 * background is killed too, so nothing outlives the call.
 */
export function execOnHost(
  command: string,
  where: { cwd: string; env: Record<string, string> },
  run: ExecRun,
): Promise<ExecResult> {
  const child = spawn('/bin/sh', ['-c', command], {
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
  return supervise(child, run, {
    stop: killGroup,
    // Background processes keep the pipes open: end them with the command.
    exited: () => killGroup('SIGKILL'),
  });
}

interface Supervision {
  /** Stops the command and its children. */
  stop(sig: NodeJS.Signals): void;
  /** After the main process exited. */
  exited?(): void;
}

/** Collects a child's output, enforces the time limit and the abort, and reports how it ended. */
function supervise(child: ChildProcess, run: ExecRun, how: Supervision): Promise<ExecResult> {
  const started = Date.now();
  const output = new BoundedText(run.maxChars);
  return new Promise((resolve) => {
    let stopped: ExecResult['stopped'];
    let killTimer: NodeJS.Timeout | undefined;
    const stop = (why: 'timeout' | 'aborted') => {
      if (stopped) return;
      stopped = why;
      how.stop('SIGTERM');
      killTimer = setTimeout(() => how.stop('SIGKILL'), KILL_GRACE_MS);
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
      how.exited?.();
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
class BoundedText {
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
