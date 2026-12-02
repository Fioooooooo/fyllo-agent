/** Instance id of a Source, chosen by the application: `github-main`, `alerts-prod`, `cli`. */
export type SourceId = string;

/** `<source>:<local thread id>`, e.g. `github-main:org/repo#123`. */
export type ThreadRef = `${SourceId}:${string}`;

/** `<source>:<source-local id>`, e.g. `github-main:issue-comment/1876543`. */
export type TriggerId = `${SourceId}:${string}`;

/** A ULID in production. */
export type TicketId = string;

export type ActorKind = 'human' | 'bot' | 'system';

/** Who caused a Trigger. Identities are per Source and never mapped across Sources. */
export interface Actor {
  /** Identity on its Source. */
  id: string;
  kind: ActorKind;
  name?: string;
}

/** Where a message goes: the write side of a Thread. */
export interface ChannelAddress {
  source: SourceId;
  /** Source-defined: `org/repo#123`, `chat:oc_xxx/thread:om_yyy`. */
  target: string;
  /** Message to reply under, when the Source supports it. */
  replyTo?: string;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}
