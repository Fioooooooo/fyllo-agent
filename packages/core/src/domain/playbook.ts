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
 * An application-defined kind of work. This is the M0 subset of the design: correlation,
 * tools, workspaces, `endOn`, actions, limits, hooks and spawning come in later milestones.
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

  stages: Record<string, StageSpec>;
  initialStage: string;

  communication: CommunicationPolicy;
}
