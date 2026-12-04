import type { ActionPolicy } from './actions.js';
import type { Admission } from './gate.js';
import type { TicketInfo } from './ticket.js';
import type { Trigger } from './trigger.js';

/** A playbook's decision for an admitted Trigger that no Ticket owns. */
export type Match = 'start' | 'candidate' | 'no';

/** How inferred starts are handled. Explicit requests always run. */
export type PlaybookMode = 'off' | 'observe' | 'auto';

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
 * An application-defined kind of work. A subset of the design: correlation,
 * `endOn`, limits, hooks, spawning and approvals come in later milestones.
 */
export interface Playbook {
  id: string;
  /** Bump on any change. Mandates record it. */
  version: number;
  /** One line. The router sees this. */
  description: string;

  /** Pure and fast: inspect `trigger.kind`, `trigger.data` and the admission. */
  match(trigger: Trigger, admission: Admission): Match;
  mode: PlaybookMode;
  priority: Priority;

  /** Natural language. Becomes part of the worker's system prompt. */
  instructions: string;
  /**
   * Host tools the worker gets, by name: tools passed to `createFramework({ tools })`. The
   * protocol tools (`report`, `ack`, `handback`, `read`) are always there; don't list them.
   */
  tools?: string[];
  /**
   * The `kind` of a workspace provider passed to `createFramework({ workspaces })`. The worker
   * gets that workspace's tools besides `tools`, and its `describe` in the system prompt.
   */
  workspace?: string;
  /**
   * Tools of the runtime itself (a harness's shell or editor) the worker may use, from the
   * runtime's `capabilities.builtinTools`. Needs a `workspace`, which makes them safe to run.
   */
  builtinTools?: string[];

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
