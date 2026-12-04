import type { Effect } from '../core/effects.js';
import type { Disposable, ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord } from '../domain/events.js';
import type { Decision, DecisionKind, Ticket } from '../domain/ticket.js';
import type { ToolCall } from '../domain/tool-call.js';
import type { Thread, Trigger } from '../domain/trigger.js';

/**
 * Where Fyllo keeps its state. Documents are JSON values plus Dates and go through
 * `encodeDocument` / `decodeDocument`. Every store passes the contract suite in
 * `@fyllo-agent/testing/contract`.
 */
export interface Store {
  /**
   * Serializable unit of work: all or nothing. Effects enqueued inside commit with the
   * domain changes. Once this store has lost a lease it held, every transaction fails with
   * `LeaseLostError` (fencing).
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Waits until `options.owner` holds the lease `name`, then keeps renewing it every
   * `ttlMs / 3`. Rejects with the signal's reason when `options.signal` aborts first.
   */
  acquireLease(name: string, options: LeaseOptions): Promise<Lease>;
  close(): Promise<void>;
}

export interface LeaseOptions {
  /** Unique per engine process. */
  owner: string;
  /** How long the lease lasts without a renewal. */
  ttlMs: number;
  signal?: AbortSignal;
}

export interface Lease extends Disposable {
  readonly name: string;
  readonly owner: string;
  /** Resolves when another owner has taken the lease. `dispose()` releases it without resolving. */
  readonly lost: Promise<void>;
}

export interface Tx {
  triggers: Repo<TriggerId, Trigger>;
  threads: Repo<ThreadRef, Thread>;
  tickets: TicketRepo;
  decisions: DecisionRepo;
  /** The disposition log: what happened to each Trigger. */
  dispositions: Repo<TriggerId, DispositionRecord>;
  effects: EffectQueue;
  /** Small values by key, such as a Source's polling cursor (`SourceContext.state`). */
  kv: KeyValue;
  /** Full host tool call records, by `<ticketId>/<n>` (the ticket keeps the ledger entries). */
  toolCalls: Repo<string, ToolCall>;
}

/** Documents by id. `put` replaces the whole document. */
export interface Repo<K extends string, T extends { id: K }> {
  get(id: K): Promise<T | undefined>;
  put(doc: T): Promise<void>;
}

/** Filters for `DecisionRepo.list`. Every field is optional; all given fields must match. */
export interface DecisionQuery {
  /** Only these kinds, e.g. `['would_accept']`. */
  kinds?: DecisionKind[];
  playbook?: string;
  /** Only decisions with `at >= since`. */
  since?: Date;
  /** Only decisions with `at < before`. Pass the oldest `at` of a page to get the next page. */
  before?: Date;
  /** Default 100, at most 1000. */
  limit?: number;
}

export interface DecisionRepo extends Repo<string, Decision> {
  /** Matching decisions, newest first (by `at`, then `id`, both descending). */
  list(query?: DecisionQuery): Promise<Decision[]>;
}

/** Resolves a query's `limit`: default 100, clamped to 1…1000. */
export function decisionLimit(query: DecisionQuery = {}): number {
  const limit = query.limit ?? 100;
  return Math.min(1000, Math.max(1, Math.trunc(limit)));
}

/**
 * Small values by key. Values are documents (JSON values plus Dates), stored with
 * `encodeDocument`; `set` throws on anything else.
 */
export interface KeyValue {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface TicketRepo extends Repo<TicketId, Ticket> {
  /** Tickets with status `open`, oldest first. */
  listOpen(): Promise<Ticket[]>;
}

/** An effect row. */
export type StoredEffect = Effect & {
  /** Monotonic insertion order. */
  seq: number;
  /** Bumped when the same `(kind, key)` is enqueued again. */
  generation: number;
  /** Failures since the row was (re-)enqueued. */
  attempts: number;
  /** `null`: parked after a permanent failure; it runs again only when re-enqueued. */
  dueAt: Date | null;
  lastError?: string;
};

export interface EffectQueue {
  /**
   * UPSERT by `(kind, key)`. A new row is due at `now`, or at the effect's `notBefore`.
   * The stored row has no `notBefore`; it becomes `dueAt`. Re-enqueueing an existing row keeps
   * its `seq`, replaces its payload, bumps its `generation`, resets `attempts` and
   * `lastError`, and makes it due again (at `now` or `notBefore`), even when it was parked.
   */
  enqueue(effects: Effect[], now: Date): Promise<void>;
  /**
   * Rows with `dueAt <= now`, in `seq` order, at most `limit`. A row is held back while an
   * earlier row with the same `orderKey` is waiting; parked rows don't hold their `orderKey`.
   */
  due(now: Date, limit: number): Promise<StoredEffect[]>;
  /** The earliest `dueAt` of a row that isn't parked, or `null` when there is none. */
  nextDueAt(): Promise<Date | null>;
  /** Parked rows in `seq` order, at most `limit`. */
  parked(limit: number): Promise<StoredEffect[]>;
  /** Deletes the row, unless it was re-enqueued (its generation changed) meanwhile. */
  complete(effect: StoredEffect): Promise<void>;
  /**
   * Records a failure: `attempts + 1`, `lastError`, and the row is due again at `retryAt`;
   * `null` parks it. Ignored when the row was re-enqueued meanwhile.
   */
  fail(effect: StoredEffect, error: string, retryAt: Date | null): Promise<void>;
  /** Moves the row to `until` without counting a failure. Ignored when it was re-enqueued. */
  postpone(effect: StoredEffect, until: Date): Promise<void>;
}
