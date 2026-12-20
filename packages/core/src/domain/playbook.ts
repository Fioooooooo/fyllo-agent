import type { ToolDefinition } from '../spi/tools.js';
import type { ActionPolicy } from './actions.js';
import type { Admission } from './gate.js';
import type { TicketInfo } from './ticket.js';
import type { Trigger } from './trigger.js';

/** A playbook's decision for an admitted Trigger that no Ticket owns. */
export type Match = 'start' | 'candidate' | 'no';

/** How inferred starts are handled. An explicit start bypasses this mode. */
export type PlaybookMode = 'off' | 'observe' | 'auto';

export type EndOutcome = 'done' | 'dropped' | 'closed';

export type Priority = 'urgent' | 'normal' | 'low';

export interface StageSpec {
  /** Shown to the worker and on the panel. */
  description: string;
  /** Allowed transitions. */
  next: string[];
  /** Evidence names required to enter this stage. */
  evidence?: string[];
  /** Entering this stage ends the Ticket with this outcome. */
  terminal?: 'done' | 'dropped';
}

export interface CommunicationPolicy {
  /**
   * Who acknowledges a new Ticket. `template` posts `ackTemplate` on accept; `worker`: the
   * worker is told to call the `ack` protocol tool first; `none`: no acknowledgement.
   */
  ack: 'worker' | 'template' | 'none';
  ackTemplate?: (ticket: TicketInfo) => string;
  /** `stage`: one short message per stage change. */
  progress: 'none' | 'stage';
  /** Hard cap on words per message to people. */
  maxWords: number;
}

/**
 * Text and tools a Playbook gives its Workers (design 03, "Kits"). A plain value: Core reads it
 * when it builds a Worker's prompt and tool list. No lifecycle, no stored state. A helper that
 * needs I/O (reading files, connecting to a server) is awaited by the application before
 * `createFramework`, and the application closes what it opened.
 */
export interface WorkerKit {
  /** Markdown added to the Worker's system prompt, after the Playbook's `instructions`. */
  instructions?: string;
  /** Tools added to the Worker's tool list. */
  tools?: ToolDefinition[];
}

/**
 * An application-defined kind of work. A subset of the design: correlation,
 * cost limits, hooks, spawning and approvals are not built yet.
 */
export interface Playbook {
  id: string;
  /** Bump for behavior or tool grant changes. The Mandate records the version but does not pin it. */
  version: number;
  /** One line. The router sees this. */
  description: string;

  /** Pure and fast: inspect `trigger.kind`, `trigger.data` and the admission. */
  match(trigger: Trigger, admission: Admission): Match;
  /** End a subscribed Ticket instead of waking it. A matching event never resumes it. */
  endOn?(trigger: Trigger, ticket: TicketInfo): EndOutcome | null;
  mode: PlaybookMode;
  priority: Priority;
  /** Per Ticket: worker turns across Assignments; silence during one turn. */
  limits?: { maxTurns?: number; stallMs?: number };

  /** Natural language. Becomes part of the worker's system prompt. */
  instructions: string;
  /**
   * Host tools by definition or by name in `createFramework({ tools })`. The
   * protocol tools (`report`, `ack`, `handback`, `read`, `follow_thread`, `unfollow_thread`) are always there; don't list them.
   */
  tools?: (string | ToolDefinition)[];
  /** Text and tools composed into this Playbook's Workers, in order. */
  kits?: WorkerKit[];
  /**
   * The `kind` of a workspace provider passed to `createFramework({ workspaces })`. The worker
   * gets that workspace's tools besides `tools`, and its `describe` in the system prompt.
   */
  workspace?: string;

  stages: Record<string, StageSpec>;
  initialStage: string;

  /**
   * What the worker may do without asking, per risk level. Default: `read` and `draft` run,
   * `reversible` and `irreversible` are refused. Always the current playbook's policy, also
   * for tickets started under an older version.
   */
  actions?: ActionPolicy;

  communication: CommunicationPolicy;
}
