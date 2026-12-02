import type { Effect } from '../core/effects.js';
import type { ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { Decision, Ticket } from '../domain/ticket.js';
import type { Thread, Trigger } from '../domain/trigger.js';

/**
 * Where Fyllo keeps its state. M0 subset of the design: the engine lease comes with the
 * durable stores (M1).
 */
export interface Store {
  /** Serializable unit of work. Effects enqueued inside commit with the domain changes. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface Tx {
  triggers: Repo<TriggerId, Trigger>;
  threads: Repo<ThreadRef, Thread>;
  tickets: Repo<TicketId, Ticket>;
  decisions: Repo<string, Decision>;
  effects: EffectQueue;
}

/** Documents by id. `put` replaces the whole document. */
export interface Repo<K extends string, T extends { id: K }> {
  get(id: K): Promise<T | undefined>;
  put(doc: T): Promise<void>;
}

/** An effect row. */
export type StoredEffect = Effect & {
  /** Monotonic insertion order. */
  seq: number;
  /** Bumped when the same `(kind, key)` is enqueued again. */
  generation: number;
  attempts: number;
  /** `null`: parked after a failure; it runs again only when re-enqueued. */
  dueAt: Date | null;
  lastError?: string;
};

export interface EffectQueue {
  /**
   * UPSERT by `(kind, key)`: re-enqueueing an existing row replaces its payload, bumps its
   * `generation` and makes it due again.
   */
  enqueue(effects: Effect[], now: Date): Promise<void>;
  /**
   * Rows with `dueAt <= now`, in `seq` order. A row whose `orderKey` has an earlier row still
   * in the queue (due, waiting or parked) is held back.
   */
  due(now: Date, limit: number): Promise<StoredEffect[]>;
  /** Deletes the row, unless it was re-enqueued (its generation changed) meanwhile. */
  complete(effect: StoredEffect): Promise<void>;
  /** Records a failure. `retryAt: null` parks the row. */
  fail(effect: StoredEffect, error: string, retryAt: Date | null): Promise<void>;
}
