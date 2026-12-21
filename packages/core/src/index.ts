// Public API of @fyllo-agent/core, for applications. Adapter authors: @fyllo-agent/core/spi.
// See content/docs/usage/reference/core.md.

export { activityOf } from './core/activity.js';
export type { Command, CommandType } from './core/commands.js';
export { decide } from './core/decide.js';
export type { Effect, EffectKind } from './core/effects.js';
export { parseReportInput, reportInputSchema } from './core/report-input.js';
export type { Changes, CoreConfig, Env, Reply, State, Transition } from './core/state.js';
export type { ActionPolicy, Risk } from './domain/actions.js';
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
export { definePlaybook } from './domain/define-playbook.js';
export type { Disposition, DispositionRecord, DomainEvent } from './domain/events.js';
export type { Admission, Gate, GateContext, Strength } from './domain/gate.js';
export type {
  CommunicationPolicy,
  EndOutcome,
  Match,
  Playbook,
  PlaybookMode,
  Priority,
  StageSpec,
  WorkerKit,
} from './domain/playbook.js';
export { shortNameFor } from './domain/short-name.js';
export type {
  Activity,
  Assignment,
  AssignmentEndReason,
  AssignmentStatus,
  Decision,
  DecisionKind,
  EffectFailure,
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
  TicketMessage,
  TicketOutcome,
  TicketStatus,
  TicketWorkspace,
} from './domain/ticket.js';
export { ticketInfo } from './domain/ticket.js';
export type { ToolCall, ToolCallEntry, ToolCallOutcome } from './domain/tool-call.js';
export type { Subscription, Thread, Trigger, TriggerInput } from './domain/trigger.js';
export type { AllowlistEntry } from './gates/allowlist.js';
export { allowlistGate } from './gates/allowlist.js';
export type { LoopOptions, LoopRuntime } from './loop/loop-runtime.js';
export { loopRuntime } from './loop/loop-runtime.js';
export { readDocument } from './shell/document.js';
export type { Fyllo, FylloOptions } from './shell/framework.js';
export { createFyllo } from './shell/framework.js';
export { REDACTED } from './shell/redact.js';
export { Later, LeaseLostError, PermanentError, TransientError } from './spi/errors.js';
export type { Logger } from './spi/logger.js';
export { silentLogger } from './spi/logger.js';
export type { Observer } from './spi/observer.js';
export type { ModelRef, ToolResult } from './spi/runtime.js';
export { withSandbox } from './spi/sandbox.js';
export type { SecretResolver } from './spi/secrets.js';
export type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StandardTypedV1,
} from './spi/standard-schema.js';
export type { ToolContext, ToolDefinition, ToolInput, ToolInputIssue } from './spi/tools.js';
export { toolInput } from './spi/tools.js';
