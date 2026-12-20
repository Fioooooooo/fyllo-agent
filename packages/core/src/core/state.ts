import type { ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord, DomainEvent } from '../domain/events.js';
import type { Gate } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import type { Decision, Ticket, TicketStatus } from '../domain/ticket.js';
import type { ToolCall } from '../domain/tool-call.js';
import type { Thread, Trigger } from '../domain/trigger.js';
import type { Effect } from './effects.js';

/** Application configuration that decisions depend on. */
export interface CoreConfig {
  gate: Gate;
  /** Pure secret scan before deriving titles, messages and recovery previews. */
  scan?: (text: string) => { text: string; matches: number };
  /** Enabled playbooks by id. */
  playbooks: ReadonlyMap<string, Playbook>;
}

/**
 * The snapshot `decide` works on. The shell loads what each command needs; a record
 * missing from a map does not exist.
 */
export interface State {
  config: CoreConfig;
  triggers: ReadonlyMap<TriggerId, Trigger>;
  threads: ReadonlyMap<ThreadRef, Thread>;
  tickets: ReadonlyMap<TicketId, Ticket>;
  /** Disposition log entries; loaded only for handbacks and Router commands. */
  dispositions: ReadonlyMap<TriggerId, DispositionRecord>;
}

/** Everything non-deterministic, passed in so `decide` stays pure. */
export interface Env {
  now: Date;
  newId(): string;
}

/** Whole documents to upsert. */
export interface Changes {
  triggers: Trigger[];
  threads: Thread[];
  tickets: Ticket[];
  decisions: Decision[];
  dispositions: DispositionRecord[];
  /** Full tool call records (`Tx.toolCalls`). */
  toolCalls: ToolCall[];
}

export type Reply =
  | { type: 'receive'; result: 'accepted' | 'duplicate' }
  | {
      type: 'report';
      ok: true;
      stage: string;
      status: TicketStatus;
      /** The report's message was not posted: the same text already went to every channel. */
      alreadySent?: true;
    }
  | {
      type: 'report';
      ok: false;
      reason: string;
      allowedStages?: string[];
      missingEvidence?: string[];
    }
  | {
      type: 'ack';
      ok: true;
      /** Not posted: the same text already went to every channel. */
      alreadySent?: true;
    }
  | { type: 'ack'; ok: false; reason: string }
  /** `result`: where the Trigger went, in words for the worker. */
  | { type: 'handback'; ok: true; result: string }
  | { type: 'handback'; ok: false; reason: string }
  | { type: 'subscription'; ok: true }
  | { type: 'subscription'; ok: false; reason: string }
  /** A host tool call was recorded as number `n` in the ticket's ledger. */
  | { type: 'tool_call'; n: number }
  | { type: 'ignored'; reason: string };

export interface Transition {
  changes: Changes;
  effects: Effect[];
  events: DomainEvent[];
  reply?: Reply;
}
