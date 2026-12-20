import type { TicketInfo, ToolDefinition } from '@fyllo-agent/core';
import type { Sandbox, WorkspaceHandle, WorkspaceReleaseMode } from '@fyllo-agent/core/spi';

/** Creates and releases one Sandbox per Ticket: local, a container, a remote machine. */
export interface SandboxBackend {
  /**
   * The Ticket's Sandbox: the existing one, or a new, empty one when there is none (never
   * created, destroyed, or lost). Idempotent per Ticket. Never removes contents: whatever it
   * finds for the Ticket is reused as it is, even when the backend can't tell how it got there.
   */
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
   * every launch. The Sandbox may be a replacement that lacks what this Workspace put there
   * earlier, or may hold contents this Workspace can't identify. So the Workspace verifies
   * what it relies on, and never deletes what it can't identify as its own.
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

export { SANDBOX_OUTPUT_MAX } from './exec.js';
export { type LocalSandboxOptions, localSandbox } from './local-sandbox.js';
export { withSandbox } from './with-sandbox.js';
