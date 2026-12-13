import {
  type TicketId,
  type TicketInfo,
  type ToolContext,
  type ToolDefinition,
  toolInput,
} from '@fyllo-agent/core';
import type {
  WorkspaceHandle,
  WorkspaceProvider,
  WorkspaceReleaseMode,
} from '@fyllo-agent/core/spi';

export interface FakeWorkspaceOptions {
  /** What a playbook's `workspace` names. Default `'fake'`. */
  kind?: string;
  /** The files every new workspace starts with, by path (`src/app.ts`). */
  files?: Record<string, string>;
  /** The handle's `describe`. Default: a line naming the ticket's short name. */
  describe?: string | ((ticket: TicketInfo) => string);
  /**
   * Makes `prepare` fail: return the error to throw (a `TransientError` retries, a
   * `PermanentError` parks the effect), or `undefined` to succeed. `attempt` counts from 1 per
   * ticket.
   */
  failPrepare?(ticket: TicketInfo, attempt: number): Error | undefined;
}

export type FakeWorkspaceCall =
  | { op: 'prepare'; ticket: TicketId }
  | { op: 'release'; ticket: TicketId; mode: WorkspaceReleaseMode };

/** An in-memory `WorkspaceProvider` with file tools, for tests. */
export interface FakeWorkspace extends WorkspaceProvider {
  readonly kind: string;
  readonly tools: ToolDefinition[];
  /** Every `prepare` and `release`, in order, also the failed ones. */
  readonly calls: FakeWorkspaceCall[];
  /** A ticket's files, or `undefined` when it has no workspace (never prepared, or destroyed). */
  files(ticket: TicketId): Record<string, string> | undefined;
  /** `prepared`, `kept` (released with `keep`), or `undefined`. */
  state(ticket: TicketId): 'prepared' | 'kept' | undefined;
}

interface Space {
  handle: WorkspaceHandle;
  files: Map<string, string>;
  state: 'prepared' | 'kept';
}

/**
 * A workspace provider that keeps each ticket's files in memory. Its tools have the names and
 * risk levels of `@fyllo-agent/workspace-git`'s file tools: `workspace_read_file` (`read`) and
 * `workspace_write_file` (`draft`).
 */
export function fakeWorkspace(options: FakeWorkspaceOptions = {}): FakeWorkspace {
  const kind = options.kind ?? 'fake';
  const calls: FakeWorkspaceCall[] = [];
  const spaces = new Map<TicketId, Space>();
  const byHandle = new Map<string, Space>();
  const attempts = new Map<TicketId, number>();

  const describe = (ticket: TicketInfo) =>
    typeof options.describe === 'function'
      ? options.describe(ticket)
      : (options.describe ??
        `A fake workspace for ${ticket.shortName}. Use workspace_read_file and workspace_write_file.`);

  const spaceOf = (ctx: ToolContext): Space => {
    const space = ctx.workspace && byHandle.get(ctx.workspace.id);
    if (!space) throw new Error('no workspace is prepared for this ticket');
    return space;
  };

  const readFile: ToolDefinition<{ path: string }> = {
    name: 'workspace_read_file',
    description: 'Read a file of the workspace.',
    input: pathInput(),
    risk: 'read',
    async invoke({ path }, ctx) {
      const text = spaceOf(ctx).files.get(path);
      return text === undefined ? { text: `No file '${path}'.`, isError: true } : { text };
    },
  };

  const writeFile: ToolDefinition<{ path: string; content: string }> = {
    name: 'workspace_write_file',
    description: 'Create or replace a file of the workspace.',
    input: toolInput<{ path: string; content: string }>({
      jsonSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      validate: (value) => ({ value: value as { path: string; content: string } }),
    }),
    risk: 'draft',
    async invoke({ path, content }, ctx) {
      spaceOf(ctx).files.set(path, content);
      return { text: `Wrote ${path} (${content.length} chars).` };
    },
  };

  return {
    kind,
    tools: [readFile, writeFile],
    calls,

    async prepare(ticket) {
      calls.push({ op: 'prepare', ticket: ticket.id });
      const attempt = (attempts.get(ticket.id) ?? 0) + 1;
      attempts.set(ticket.id, attempt);
      const failure = options.failPrepare?.(ticket, attempt);
      if (failure) throw failure;
      let space = spaces.get(ticket.id);
      if (!space) {
        const handle: WorkspaceHandle = {
          id: `${kind}-${ticket.shortName}`,
          cwd: `/workspaces/${ticket.shortName}`,
          env: {},
          describe: describe(ticket),
        };
        space = { handle, files: new Map(Object.entries(options.files ?? {})), state: 'prepared' };
        spaces.set(ticket.id, space);
        byHandle.set(handle.id, space);
      }
      space.state = 'prepared';
      return structuredClone(space.handle);
    },

    async release(ticket, mode) {
      calls.push({ op: 'release', ticket: ticket.id, mode });
      const space = spaces.get(ticket.id);
      if (!space) return;
      if (mode === 'destroy') {
        spaces.delete(ticket.id);
        byHandle.delete(space.handle.id);
      } else space.state = 'kept';
    },

    files(ticket) {
      const space = spaces.get(ticket);
      return space && Object.fromEntries([...space.files].sort(([a], [b]) => a.localeCompare(b)));
    },

    state(ticket) {
      return spaces.get(ticket)?.state;
    },
  };
}

function pathInput() {
  return toolInput<{ path: string }>({
    jsonSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'A relative path, e.g. src/app.ts.' } },
      required: ['path'],
    },
    validate: (value) => ({ value: value as { path: string } }),
  });
}
