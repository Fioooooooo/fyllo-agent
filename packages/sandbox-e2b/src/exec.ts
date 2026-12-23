import type { SandboxExecOptions, SandboxExecResult } from '@fyllo-agent/core/spi';
import { BoundedText, SANDBOX_OUTPUT_MAX } from '@fyllo-agent/sandbox-local';
import { CommandExitError, type Sandbox } from 'e2b';

// The SDK runs a shell line and stops only that shell. These scripts add what `Sandbox.exec`
// promises: an argument vector, and nothing that outlives the call.

/** Prints its process id, which is also its process group, then becomes the command. */
const START = 'echo $$; cd "$1" || exit 127; shift; exec "$@"';

/** Runs START in its own process group, and kills what the command left running. */
const RUN = `setsid sh -c '${START}' sh "$@" 2>&1 & wait $!; code=$?; kill -KILL -$! 2>/dev/null; exit $code`;

/** SIGTERM to the process group, SIGKILL 2 s later. */
const stopGroup = (group: string) => `kill -TERM -${group}; sleep 2; kill -KILL -${group}; true`;

/** How the shell reports a command that `stopGroup` ended. */
const STOP_SIGNALS: Record<number, string> = { 143: 'SIGTERM', 137: 'SIGKILL' };

export async function execInSandbox(
  { commands }: Sandbox,
  command: readonly string[],
  cwd: string,
  run: SandboxExecOptions,
): Promise<SandboxExecResult> {
  const output = new BoundedText(SANDBOX_OUTPUT_MAX);
  let setGroup!: (id: string) => void;
  const group = new Promise<string>((resolve) => {
    setGroup = resolve;
  });
  let firstLine: string | undefined = '';

  // The SDK appends its first argument to `shell`, so together they are the whole vector.
  const argv = ['/bin/sh', '-c', RUN, 'sh', cwd, ...command];
  const started = Date.now();
  const handle = await commands.run(argv.at(-1) as string, {
    shell: argv.slice(0, -1),
    envs: run.env,
    background: true,
    retainOutput: false,
    timeoutMs: 0,
    onStdout(text) {
      if (firstLine === undefined) return output.add(text);
      firstLine += text;
      const end = firstLine.indexOf('\n');
      if (end < 0) return;
      setGroup(firstLine.slice(0, end));
      output.add(firstLine.slice(end + 1));
      firstLine = undefined;
    },
  });

  let stopped: SandboxExecResult['stopped'];
  let failStop!: (error: unknown) => void;
  const stopFailed = new Promise<never>((_, reject) => {
    failStop = reject;
  });
  const stop = (why: 'timeout' | 'aborted') => {
    if (stopped) return;
    stopped = why;
    group.then((id) => commands.run(stopGroup(id), { shell: ['/bin/sh', '-c'] })).catch(failStop);
  };
  const timer = setTimeout(() => stop('timeout'), run.timeoutMs);
  const onAbort = () => stop('aborted');
  if (run.signal.aborted) onAbort();
  else run.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await Promise.race([handle.wait(), stopFailed]);
  } catch (e) {
    // The SDK throws for a non-zero exit code.
    if (!(e instanceof CommandExitError)) throw e;
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener('abort', onAbort);
  }
  const code = handle.exitCode as number;
  const signal = (stopped && STOP_SIGNALS[code]) ?? null;
  return {
    exitCode: signal ? null : code,
    signal,
    durationMs: Date.now() - started,
    ...(stopped ? { stopped } : {}),
    output: output.text(),
    totalChars: output.total,
  };
}
