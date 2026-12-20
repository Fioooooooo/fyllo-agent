import type { Actor, ChannelAddress, SourceId, ThreadRef, TicketId, TriggerId } from './common.js';
import type { EndOutcome } from './playbook.js';
import type { ToolCallEntry } from './tool-call.js';
import type { Subscription } from './trigger.js';

/** What an accept grants. Immutable. */
export interface Mandate {
  playbook: string;
  playbookVersion: number;
  strength: 'explicit' | 'inferred';
  actor: Actor;
  source: SourceId;
  matchedBy: 'playbook' | 'router';
  /** What the work is for, in words. */
  scope: string;
}

export type TicketStatus = 'open' | 'ended';

export type TicketOutcome = EndOutcome | 'stopped' | 'failed';

export type AssignmentStatus = 'pending' | 'running' | 'ended';

export type AssignmentEndReason =
  | 'ticket_ended'
  | 'retry'
  | 'host_restart'
  | 'limit_exceeded'
  | 'stopped';

/** The binding of a Ticket to one worker session. */
export interface Assignment {
  id: string;
  /** Runtime session key: `worker:<ticketId>`. */
  session: string;
  status: AssignmentStatus;
  /** A turn is in progress. */
  inTurn: boolean;
  /**
   * Pending, but not launched until the next Input arrives. Set by recovery for a worker
   * that was idle when the host stopped (design 04, "Recovery").
   */
  waitsForInput?: true;
  /** Initialization context sent in the assignment card after a restart or retry. */
  recovery?: string;
  /** The first Input of a resumed Ticket, included in this Assignment's card. */
  resumeInput?: string;
  endReason?: AssignmentEndReason;
  /** Which Worker limit stopped the session. */
  limit?: 'maxTurns' | 'stallMs';
  /** The runtime error that ended it, if one did. */
  error?: string;
  createdAt: Date;
  startedAt?: Date;
  endedAt?: Date;
}

export type InputKind = 'trigger' | 'approval' | 'action' | 'note';

/** Something delivered to a worker. Stored before delivery. */
export interface Input {
  id: string;
  kind: InputKind;
  /** For `trigger` Inputs. */
  trigger?: TriggerId;
  /** For `trigger` Inputs: whether a person sent it. */
  fromHuman?: boolean;
  text: string;
  at: Date;
  /** The Assignment it was delivered to. */
  assignment?: string;
  consumed: boolean;
  /** The worker handed it back as not this Ticket's work (`handback`). */
  handedBack?: { reason: string; at: Date };
}

export const EVIDENCE_KINDS = ['text', 'log', 'url', 'file'] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface EvidenceInput {
  name: string;
  kind: EvidenceKind;
  value: string;
}

/** A named artifact attached to a Ticket. */
export interface Evidence extends EvidenceInput {
  at: Date;
  /** The Report that attached it. */
  report?: string;
}

export const REPORT_STATES = ['progress', 'ready', 'blocked', 'failed', 'dropped'] as const;

export type ReportState = (typeof REPORT_STATES)[number];

/** The arguments of the `report` protocol tool. */
export interface ReportInput {
  state: ReportState;
  /** Requested stage transition. */
  stage?: string;
  evidence?: EvidenceInput[];
  /** Internal, for the router and the panel. */
  summary: string;
  /** For people. Posted per the playbook's communication policy. */
  message?: string;
  /** One concrete question for a person. */
  question?: string;
}

/** An accepted Report. */
export interface Report extends ReportInput {
  id: string;
  assignment: string;
  at: Date;
  /** The stage when the report arrived. */
  stageBefore: string;
}

export type Activity =
  | 'needs_person/approval'
  | 'needs_person/answer'
  | 'needs_person/review'
  | 'needs_person/blocked'
  | 'queued'
  | 'idle'
  | 'working';

/**
 * An effect of the Ticket that failed for good (parked) or 3 times in a row. It is Attention
 * until the effect succeeds (`resolvedAt`), a person writes, or the Ticket ends.
 */
export interface EffectFailure {
  kind: string;
  key: string;
  error: string;
  /** Parked: it won't be retried. Otherwise it keeps retrying with backoff. */
  permanent: boolean;
  at: Date;
  resolvedAt?: Date;
}

/**
 * A message to people in the Ticket's message ledger (design 04, "The outbox"). Recorded when
 * it is queued; `sent` once the Source accepted it; `failed` when it was parked.
 */
export interface TicketMessage {
  /** The `OutboundMessage` id: stable across retries. */
  id: string;
  to: ChannelAddress;
  /** As sent: already cut to `maxWords`. */
  text: string;
  status: 'queued' | 'sent' | 'failed';
  queuedAt: Date;
  sentAt?: Date;
  /** The id the Source gave the message. */
  sourceMessageId?: string;
  /** The message acknowledges this Trigger (an `ack` or the playbook's ack template). */
  ackOf?: TriggerId;
}

/** The Ticket's workspace (design 02, "Workspace"), when its playbook names one. */
export interface TicketWorkspace {
  /** The `WorkspaceProvider` kind, from the playbook when the Ticket was created. */
  kind: string;
  /** Set once prepared: the handle's id and working directory. */
  id?: string;
  cwd?: string;
  preparedAt?: Date;
  /** Set once released at the Ticket's end. */
  released?: { mode: 'keep' | 'destroy'; at: Date };
}

/** One unit of authorized work following one playbook. */
export interface Ticket {
  id: TicketId;
  title: string;
  /**
   * For directories, branches and project names: `<playbook>-<title words>-<id end>`, e.g.
   * `bugfix-null-pointer-on-login-7k2qpx`. Matches `^[a-z0-9][a-z0-9-]*$`, at most 48 chars.
   */
  shortName: string;
  mandate: Mandate;
  status: TicketStatus;
  outcome?: TicketOutcome;
  stage: string;
  /** The Trigger whose accept created the Ticket. */
  origin: TriggerId;
  /** Structured data of the origin Trigger. */
  data: Record<string, unknown>;
  threads: { thread: ThreadRef; kind: Subscription['kind'] }[];
  /** Where messages to people go. */
  channels: ChannelAddress[];
  assignments: Assignment[];
  /** Number of worker turns started across all Assignments. */
  turns?: number;
  /** Short handoff from the Router, included in the assignment card. */
  routerNote?: string;
  inputs: Input[];
  reports: Report[];
  evidence: Evidence[];
  /** Every message to people, in the order it was queued. */
  messages: TicketMessage[];
  /** Effects of this Ticket that failed; see `EffectFailure`. */
  effectFailures: EffectFailure[];
  /** The tool call ledger: every host tool call, in order. Full records are in `Tx.toolCalls`. */
  toolCalls: ToolCallEntry[];
  workspace?: TicketWorkspace;
  /** The worker's last text when a turn ended without a report. */
  lastTurnText?: string;
  createdAt: Date;
  endedAt?: Date;
}

/** A read-only view of a Ticket for application code (templates, hooks). */
export interface TicketInfo {
  id: TicketId;
  title: string;
  /** See `Ticket.shortName`. */
  shortName: string;
  playbook: string;
  playbookVersion: number;
  stage: string;
  status: TicketStatus;
  outcome?: TicketOutcome;
  data: Record<string, unknown>;
}

export type DecisionKind = 'accept' | 'attach' | 'ignore' | 'stop' | 'unavailable' | 'would_accept';

/** The recorded outcome for a Trigger batch. */
export interface Decision {
  id: string;
  kind: DecisionKind;
  triggers: TriggerId[];
  by: 'engine' | 'router';
  playbook?: string;
  ticket?: TicketId;
  reason: string;
  at: Date;
}

export function ticketInfo(ticket: Ticket): TicketInfo {
  const info: TicketInfo = {
    id: ticket.id,
    title: ticket.title,
    shortName: ticket.shortName,
    playbook: ticket.mandate.playbook,
    playbookVersion: ticket.mandate.playbookVersion,
    stage: ticket.stage,
    status: ticket.status,
    data: ticket.data,
  };
  if (ticket.outcome) info.outcome = ticket.outcome;
  return info;
}

/** The `trigger` Input that delivered Trigger `id` to the ticket, if any. */
export function triggerInput(ticket: Ticket, id: TriggerId): Input | undefined {
  return ticket.inputs.find((i) => i.kind === 'trigger' && i.trigger === id);
}
