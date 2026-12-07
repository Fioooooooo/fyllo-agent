import type { ChannelAddress, SourceId, ThreadRef, TicketId } from '../domain/common.js';
import type { TriggerInput } from '../domain/trigger.js';
import type { Logger } from './logger.js';
import type { KeyValue } from './store.js';

/**
 * A system that produces events and receives replies. Subset of the design:
 * `follow`/`unfollow`, and the context's `http`, `every`, `followedThreads` and `health` come
 * in later milestones.
 */
export interface Source {
  /** Instance id, e.g. `github-main`. Trigger ids and thread refs start with `<id>:`. */
  readonly id: SourceId;
  /** Implementation, e.g. `github`. */
  readonly kind: string;

  start(ctx: SourceContext): Promise<void>;
  stop(): Promise<void>;

  /** Write side. Must be idempotent on `msg.id`: the framework may retry. */
  send(msg: OutboundMessage): Promise<SendResult>;

  /**
   * Optional: what the system holds now, for a worker's `read` of `source/<id>/<ref>`. Called
   * only for a ref whose `threadOf` is one of the reading ticket's Threads. Return `null` when
   * the ref names nothing, or something that doesn't belong to that Thread. Apply `read`'s
   * defaults (`READ_TEXT_LIMIT` characters; the latest `READ_ITEMS_LIMIT` items without an
   * `offset`); `textPage` pages a whole text. Throwing makes the worker's `read` answer
   * `unavailable`.
   */
  read?(
    ref: ResourceRef,
    page: PageRequest,
    options: { signal: AbortSignal },
  ): Promise<ResourcePage | null>;
  /**
   * Required with `read`: the Thread a ref belongs to, from the ref alone (no I/O), or
   * `undefined`. The ref equal to a Thread's key (its ref without `<id>:`) must name the
   * Thread's own object, such as the issue.
   */
  threadOf?(ref: ResourceRef): ThreadRef | undefined;
}

/** Source-defined, e.g. `org/repo#123/comment/456`. A worker reads it as `source/<id>/<ref>`. */
export type ResourceRef = string;

/** As the worker asked: characters for text, items for lists. */
export interface PageRequest {
  offset?: number;
  limit?: number;
}

/** `text` is characters `[offset, offset + text.length)` of `total`; `next` if there is more. */
export interface TextPage {
  offset: number;
  total: number;
  text: string;
  next?: number;
}

/** Items in time order: `[offset, offset + items.length)` of `total`. */
export interface ItemsPage {
  offset: number;
  total: number;
  items: ResourceItem[];
  next?: number;
}

export type ResourcePage = TextPage | ItemsPage;

export interface ResourceItem {
  id?: string;
  at?: Date;
  /** Who, e.g. `octocat (human)`. */
  from?: string;
  kind?: string;
  /** A preview: `itemPreview(text)` cuts it at `READ_ITEM_PREVIEW_CHARS`; set `read` then. */
  text: string;
  /** A full read pointer to the whole item, e.g. `source/github-main/org/repo#1/comment/2`. */
  read?: string;
}

/** What `read` answers: a page of a resource, or why there is none. */
export type ReadPage =
  | ({ resource: string } & ResourcePage)
  | { resource: string; error: 'not_found' | 'invalid' | 'unavailable'; message: string };

export interface SourceContext {
  /**
   * Hand an event to the framework. Idempotent by `trigger.id`. Throws `PermanentError` when
   * the id or a thread doesn't start with `<source id>:`.
   */
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  /**
   * Durable values for this Source instance, such as a polling cursor. Kept in the Store under
   * the Source's id, so they survive restarts and move with the database. Values are JSON plus
   * Dates. Each call is its own transaction.
   */
  state: KeyValue;
  log: Logger;
}

/** A message to people, sent through a Source's write side. */
export interface OutboundMessage {
  /** Stable, framework-generated. Sources must be idempotent on it. */
  id: string;
  to: ChannelAddress;
  /** Already length-limited by the framework. */
  text: string;
  ticket?: TicketId;
  format?: 'plain' | 'markdown';
}

export type SendResult =
  | { ok: true; messageId: string }
  /** `gone`: the destination can never receive it (deleted, locked). */
  | { ok: false; retry: boolean; gone?: boolean; reason: string };
