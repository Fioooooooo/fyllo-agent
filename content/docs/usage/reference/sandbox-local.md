# @fyllo-agent/sandbox-local

`localSandbox` is a `SandboxBackend` on the host. Install `@fyllo-agent/sandbox-local` alongside `@fyllo-agent/core`, and combine it with a Workspace through `withSandbox` from `@fyllo-agent/core` ([Sandbox](core/workspace.md#sandbox)).

```ts
/** Commands and files on the host, in a directory per Ticket. No isolation. */
export function localSandbox(options: LocalSandboxOptions): SandboxBackend;

export interface LocalSandboxOptions {
  /** A host directory for the Tickets' Sandboxes. Created when missing. */
  root: string;
  /** `PATH` for commands. Default: this process's `PATH` when the backend is created. */
  path?: string;
}

/** Output kept by `localSandbox` per command; beyond it, the middle is cut. */
export const SANDBOX_OUTPUT_MAX = 200_000;

/** Collects output for a backend: keeps the first and last `max / 2` characters. */
export class BoundedText {
  constructor(max: number);
  /** The whole length added, also the part that was cut. */
  total: number;
  add(s: string): void;
  text(): string;
}
```

## `localSandbox`

**No isolation.** Commands run as the engine user.

- **Layout** under `root`, per Ticket (`ticket.shortName`, unique and filesystem-safe):
    - `<root>/<shortName>/work/` is the Sandbox root.
    - `<root>/<shortName>/home/` is `HOME` for commands.
- **`acquire`:** create `work/` and `home/` when missing (`mkdir -p`), and return the Sandbox. An existing directory is reused as it is, whatever it holds; nothing is removed.
- **`exec`:** `spawn(command[0], command.slice(1), { cwd: <work>/<cwd>, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })`, with the process-group kill on time limit, abort and exit, and the 50 ms grace after `exit` for the pipes.
- **Files:** `node:fs/promises` on `<work>/<path>`.
- **`release('destroy')`:** remove `<root>/<shortName>/`. **`release('keep')`:** nothing; no process outlives a call.
- **No isolation:** commands run as the engine's user and can read and reach whatever that user can.
