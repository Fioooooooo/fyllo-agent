// Public API of @fyllo-agent/core/spi: the interfaces and helpers for writing a Source, Store,
// AgentRuntime, ModelClient or WorkspaceProvider. See content/docs/usage/reference/core.md.

export { itemPreview, READ_ITEMS_LIMIT, READ_ITEMS_MAX, textPage } from '../shell/read.js';
export { decodeDocument, encodeDocument } from './codec.js';
export type { HeldLease, LeaseBackend } from './lease.js';
export { checkFence, holdLease } from './lease.js';
export type {
  ModelClient,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelToolCall,
  ModelToolSchema,
  ModelUsage,
} from './model.js';
export type {
  AgentMessage,
  AgentRuntime,
  JsonSchema,
  PromptSection,
  RuntimeCapabilities,
  RuntimeEvent,
  SessionHandle,
  SessionSpec,
  ToolBinding,
  ToolCallOptions,
  ToolGuard,
} from './runtime.js';
export { renderSections } from './runtime.js';
export type {
  CredentialBinding,
  CredentialRequest,
  CredentialResult,
  Sandbox,
  SandboxBackend,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxedHandle,
  SandboxedWorkspace,
} from './sandbox.js';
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
} from './source.js';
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
} from './store.js';
export type { WorkspaceHandle, WorkspaceProvider, WorkspaceReleaseMode } from './workspace.js';
