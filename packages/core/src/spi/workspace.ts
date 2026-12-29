import type { TicketInfo } from '../domain/ticket.js';
import type { Sandbox } from './sandbox.js';
import type { ToolDefinition } from './tools.js';

/**
 * Where a ticket's worker works (design 02, "Workspace"): a checkout, a container, read-only
 * access to a monitoring system. A playbook names its `kind`. Its handle carries no secrets.
 */
export interface WorkspaceProvider {
  /** What a playbook's `workspace` names, e.g. `'git'`. Unique among the providers. */
  readonly kind: string;
  /**
   * Tools every worker with this workspace gets, next to its playbook's own `tools`. Their
   * `invoke` acts on `ctx.workspace`. Names follow the tool naming rule and are unique.
   */
  readonly tools?: ToolDefinition[];
  /**
   * Makes the ticket's workspace ready and returns it. Idempotent per ticket: called when the
   * ticket is accepted, and again before every launch of its worker (after a restart, a
   * retry), so it must return the existing workspace, and rebuild what is missing.
   */
  prepare(ticket: TicketInfo, signal: AbortSignal): Promise<WorkspaceHandle>;
  /**
   * The ticket ended. `destroy` (outcomes done, dropped, closed): remove everything. `keep`
   * (failed, stopped): stop what runs, keep the work for a person to look at. Idempotent, and
   * must succeed for a ticket whose workspace was never prepared.
   */
  release(ticket: TicketInfo, mode: WorkspaceReleaseMode): Promise<void>;
}

export type WorkspaceReleaseMode = 'keep' | 'destroy';

/** A prepared workspace. */
export interface WorkspaceHandle {
  /** Stable per ticket, e.g. the worktree's path or the container's name. */
  id: string;
  /** Where commands and file operations run. */
  sandbox?: Sandbox;
  /** Relative to the Sandbox root (default: root); provider-defined without a Sandbox. */
  cwd?: string;
  /** Non-secret variables only. */
  env: Record<string, string>;
  /** Shown to the worker: what is here, how to run the app and its tests. Markdown. */
  describe: string;
}
