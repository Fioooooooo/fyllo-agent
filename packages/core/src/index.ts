// Public API of @fyllo-agent/core. See docs/usage/reference/core.md.

export { activityOf } from './core/activity.js';
export type { Command, CommandType } from './core/commands.js';
export { decide } from './core/decide.js';
export type { Effect, EffectKind } from './core/effects.js';
export { parseReportInput, reportInputSchema } from './core/report-input.js';
export type { Changes, CoreConfig, Env, Reply, State, Transition } from './core/state.js';
export { truncateWords } from './core/text.js';
export type { ActionPolicy, Risk } from './domain/actions.js';
export { DEFAULT_ACTIONS } from './domain/actions.js';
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
  Match,
  Playbook,
  PlaybookMode,
  Priority,
  StageSpec,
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
export { TOOL_TEXT_INLINE_MAX, TOOL_TEXT_STORED_MAX } from './domain/tool-call.js';
export type { Subscription, Thread, Trigger, TriggerInput } from './domain/trigger.js';
export { validatePlaybooks } from './domain/validate-playbook.js';
export type { AllowlistEntry } from './gates/allowlist.js';
export { allowlistGate } from './gates/allowlist.js';
export type { LoopOptions, LoopRuntime } from './loop/loop-runtime.js';
export { loopRuntime } from './loop/loop-runtime.js';
export type { Framework, FrameworkOptions } from './shell/framework.js';
export { createFramework } from './shell/framework.js';
export {
  itemPreview,
  READ_ITEM_PREVIEW_CHARS,
  READ_ITEMS_LIMIT,
  READ_ITEMS_MAX,
  READ_TEXT_LIMIT,
  READ_TEXT_MAX,
  textPage,
} from './shell/read.js';
export type { RedactionOptions, TokenPattern } from './shell/redact.js';
export { REDACTED, TOKEN_PATTERNS } from './shell/redact.js';
export { decodeDocument, documentProblem, encodeDocument } from './spi/codec.js';
export { Later, LeaseLostError, PermanentError, TransientError } from './spi/errors.js';
export type { HeldLease, LeaseBackend } from './spi/lease.js';
export { checkFence, holdLease } from './spi/lease.js';
export type { Logger } from './spi/logger.js';
export { silentLogger } from './spi/logger.js';
export type {
  ModelClient,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  ModelToolSchema,
  ModelUsage,
} from './spi/model.js';
export type { Observer } from './spi/observer.js';
export type {
  AgentMessage,
  AgentRuntime,
  JsonSchema,
  ModelRef,
  PromptSection,
  RuntimeCapabilities,
  RuntimeEvent,
  SessionHandle,
  SessionSpec,
  ToolBinding,
  ToolCallOptions,
  ToolGuard,
  ToolResult,
} from './spi/runtime.js';
export { renderSections } from './spi/runtime.js';
export type { SecretResolver } from './spi/secrets.js';
export type {
  ItemsPage,
  OutboundMessage,
  PageRequest,
  ReadPage,
  ResourceItem,
  ResourcePage,
  ResourceRef,
  SendResult,
  Source,
  SourceContext,
  TextPage,
} from './spi/source.js';
export type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StandardTypedV1,
} from './spi/standard-schema.js';
export type {
  DecisionQuery,
  DecisionRepo,
  EffectQueue,
  KeyValue,
  Lease,
  LeaseOptions,
  Repo,
  Store,
  StoredEffect,
  TicketRepo,
  Tx,
} from './spi/store.js';
export { decisionLimit } from './spi/store.js';
export type { ToolContext, ToolDefinition, ToolInput, ToolInputIssue } from './spi/tools.js';
export { toolInput } from './spi/tools.js';
export type {
  WorkspaceHandle,
  WorkspaceProvider,
  WorkspaceReleaseMode,
} from './spi/workspace.js';
