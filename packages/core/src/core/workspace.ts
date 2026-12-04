import type { TicketId } from '../domain/common.js';
import type { Ticket, TicketOutcome, TicketWorkspace } from '../domain/ticket.js';
import type { WorkspaceReleaseMode } from '../spi/workspace.js';
import type { TransitionBuilder } from './builder.js';
import type { Command } from './commands.js';
import { sessionOrderKey } from './effects.js';

type Of<T extends Command['type']> = Extract<Command, { type: T }>;

/**
 * How a ticket's workspace is released, by outcome (design 02, "Workspace"): work that is
 * finished or not wanted is destroyed; a failed or stopped ticket keeps its work for a person.
 */
export const RELEASE_MODES: Record<TicketOutcome, WorkspaceReleaseMode> = {
  done: 'destroy',
  dropped: 'destroy',
  closed: 'destroy',
  failed: 'keep',
  stopped: 'keep',
};

/** At accept, before the launch: the workspace is ready before the worker starts. */
export function queuePrepare(b: TransitionBuilder, ticket: Ticket): void {
  if (!ticket.workspace) return;
  b.effect({
    kind: 'prepare_workspace',
    key: ticket.id,
    orderKey: sessionOrderKey(ticket.id),
    payload: { ticket: ticket.id },
  });
}

/**
 * When the ticket ends. It runs on the session's order key, after what is queued there; the
 * shell holds it back while the worker's last turn still runs.
 */
export function queueRelease(b: TransitionBuilder, ticket: Ticket, outcome: TicketOutcome): void {
  if (!ticket.workspace || ticket.workspace.released) return;
  b.effect({
    kind: 'release_workspace',
    key: ticket.id,
    orderKey: sessionOrderKey(ticket.id),
    payload: { ticket: ticket.id, kind: ticket.workspace.kind, mode: RELEASE_MODES[outcome] },
  });
}

export function workspacePrepared(b: TransitionBuilder, cmd: Of<'WorkspacePrepared'>): void {
  const workspace = workspaceOf(b, cmd.ticket);
  if (!workspace) return;
  workspace.id = cmd.id;
  if (cmd.cwd !== undefined) workspace.cwd = cmd.cwd;
  else delete workspace.cwd;
  workspace.preparedAt = b.env.now;
}

export function workspaceReleased(b: TransitionBuilder, cmd: Of<'WorkspaceReleased'>): void {
  const workspace = workspaceOf(b, cmd.ticket);
  if (workspace) workspace.released = { mode: cmd.mode, at: b.env.now };
}

/** The ticket's workspace record, for changing; `undefined` without one. */
function workspaceOf(b: TransitionBuilder, id: TicketId): TicketWorkspace | undefined {
  if (!b.peekTicket(id)?.workspace) return undefined;
  return b.ticket(id)?.workspace;
}
