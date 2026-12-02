// Public API of @fyllo-agent/core. See docs/usage/reference/core.md.

export type {
  Actor,
  ActorKind,
  ChannelAddress,
  Disposable,
  SourceId,
  ThreadRef,
  TicketId,
  TriggerId,
} from './domain/common.js';
export type { Disposition, DomainEvent } from './domain/events.js';
export type { Admission, Gate, GateContext, Strength } from './domain/gate.js';
export type {
  CommunicationPolicy,
  Match,
  Playbook,
  PlaybookMode,
  Priority,
  StageSpec,
} from './domain/playbook.js';
export type {
  Activity,
  Assignment,
  AssignmentEndReason,
  AssignmentStatus,
  Decision,
  DecisionKind,
  Evidence,
  EvidenceInput,
  EvidenceKind,
  Input,
  InputKind,
  Mandate,
  Report,
  ReportInput,
  ReportState,
  Ticket,
  TicketInfo,
  TicketOutcome,
  TicketStatus,
} from './domain/ticket.js';
export { ticketInfo } from './domain/ticket.js';
export type { Subscription, Thread, Trigger, TriggerInput } from './domain/trigger.js';
export { validatePlaybooks } from './domain/validate-playbook.js';
export type { AllowlistEntry } from './gates/allowlist.js';
export { allowlistGate } from './gates/allowlist.js';
