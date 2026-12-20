import type { EffectKind } from '../core/effects.js';
import type { TicketId } from '../domain/common.js';
import { Later, LeaseLostError, PermanentError } from '../spi/errors.js';
import type { Logger } from '../spi/logger.js';
import type { Store, StoredEffect } from '../spi/store.js';

/** Runs one effect. Throw `Later`, `PermanentError` or anything else (transient). */
type EffectHandler = (effect: StoredEffect) => Promise<void>;

/** What the dispatcher reports about an effect, after the store has recorded it. */
export type EffectOutcome =
  /** Parked: it won't run again unless re-enqueued. */
  | { type: 'parked'; effect: StoredEffect; error: string }
  /** Failed 3 times in a row; it keeps retrying. */
  | { type: 'failing'; effect: StoredEffect; error: string; attempts: number }
  /** Succeeded after it was reported as `failing`. */
  | { type: 'recovered'; effect: StoredEffect };

interface DispatcherOptions {
  store: Store;
  slots?: number;
  clock: () => Date;
  handlers: Record<EffectKind, EffectHandler>;
  /** Called after the store recorded an outcome. Must not throw. */
  onOutcome(outcome: EffectOutcome): Promise<void>;
  log: Logger;
  /** Backoff for transient failures: `min(maxMs, baseMs · 2^attempts)`. Default 1 s, 5 min. */
  backoff?: { baseMs: number; maxMs: number };
}

/** Consecutive transient failures that make an effect Attention (design 04). */
const FAILING_AFTER = 3;

export interface Dispatcher {
  /** Look for due effects now (after a commit that enqueued some). */
  kick(): void;
  /** Reserve a Worker slot beyond the current effect. Returns true for a new reservation. */
  hold(ticket: TicketId): boolean;
  release(ticket: TicketId): void;
  /** Resolves when no effect is running and none can run now. */
  idle(): Promise<void>;
  /** Stops starting effects and waits for running ones. */
  stop(): Promise<void>;
}

function workerOf(effect: StoredEffect): TicketId | undefined {
  switch (effect.kind) {
    case 'prepare_workspace':
    case 'launch':
    case 'deliver_input':
      return effect.payload.ticket;
  }
}

/**
 * The effect dispatcher (design 04, "Durability: the effect queue"). Effects run concurrently
 * up to `concurrency`; the store's `due` keeps rows with the same `orderKey` in sequence.
 * A timer wakes it at the earliest `dueAt`.
 */
export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { store, clock, handlers, log } = options;
  const concurrency = 8;
  const backoff = options.backoff ?? { baseMs: 1000, maxMs: 300_000 };
  const laterMs = 30_000;

  const running = new Map<string, Promise<void>>();
  // Per-session ordering allows only one of these effects per Ticket at a time.
  const executing = new Set<TicketId>();
  const held = new Set<TicketId>();
  const slots = options.slots ?? Infinity;

  function runnable(worker: TicketId | undefined): boolean {
    if (worker === undefined || held.has(worker)) return true;
    let used = held.size;
    for (const id of executing) if (!held.has(id)) used++;
    return used < slots;
  }
  let stopped = false;
  let pumping: Promise<void> | undefined;
  let pumpAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleWaiters: (() => void)[] = [];

  const id = (e: StoredEffect) => `${e.kind}\u0000${e.key}`;

  function kick(): void {
    if (stopped) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = pump()
      .catch((error) => log.error('effect dispatcher failed', { error: String(error) }))
      .finally(() => {
        pumping = undefined;
        if (pumpAgain) {
          pumpAgain = false;
          kick();
        } else {
          notifyIdle();
        }
      });
  }

  async function pump(): Promise<void> {
    const free = concurrency - running.size;
    if (free <= 0) return;
    const now = clock();
    // A backlog of launches must not hide active Workers' Inputs or other effects.
    const due = await store.transaction((tx) =>
      tx.effects.due(now, options.slots === undefined ? concurrency : Number.MAX_SAFE_INTEGER),
    );
    for (const effect of due) {
      if (running.size >= concurrency || stopped) break;
      if (running.has(id(effect))) continue;
      const worker = workerOf(effect);
      if (!runnable(worker)) continue;
      if (worker !== undefined) executing.add(worker);
      // Launch takes over the preparation's reservation until the card starts its turn.
      if (effect.kind === 'launch') held.delete(effect.payload.ticket);
      const run = execute(effect)
        .catch((error) =>
          // The store failed while recording the outcome (e.g. the lease was lost). The row
          // is unchanged, so the effect runs again later; nothing else to do here.
          log.error('could not record effect outcome', {
            kind: effect.kind,
            key: effect.key,
            error: String(error),
          }),
        )
        .finally(() => {
          if (worker !== undefined) executing.delete(worker);
          running.delete(id(effect));
          kick();
        });
      running.set(id(effect), run);
    }
    if (running.size < concurrency) await schedule(now);
  }

  /** A due row waiting for a slot or its orderKey must not hide a future retry/deadline. */
  async function schedule(now: Date): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const next = await store.transaction(async (tx) => {
      const first = await tx.effects.nextDueAt();
      if (!first || first > now) return first;
      // The latest representable Date includes every non-parked orderKey head.
      const heads = await tx.effects.due(new Date(8.64e15), Number.MAX_SAFE_INTEGER);
      let future: Date | null = null;
      for (const { dueAt } of heads) {
        if (dueAt && dueAt > now && (!future || dueAt < future)) future = dueAt;
      }
      return future;
    });
    if (!next || stopped) return;
    const delay = Math.max(0, next.getTime() - clock().getTime());
    timer = setTimeout(
      () => {
        timer = undefined;
        kick();
      },
      Math.min(delay, 2 ** 31 - 1),
    );
    timer.unref?.();
  }

  async function execute(effect: StoredEffect): Promise<void> {
    try {
      await handlers[effect.kind](effect);
    } catch (error) {
      await failed(effect, error);
      return;
    }
    await store.transaction((tx) => tx.effects.complete(effect));
    if (effect.attempts >= FAILING_AFTER) await report({ type: 'recovered', effect });
  }

  async function failed(effect: StoredEffect, error: unknown): Promise<void> {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const fields = { kind: effect.kind, key: effect.key, message };
    if (error instanceof LeaseLostError) {
      log.error('effect not recorded: lease lost', fields);
      return;
    }
    const now = clock().getTime();
    if (error instanceof Later) {
      log.info('effect postponed', fields);
      const until = new Date(now + (error.retryAfterMs ?? laterMs));
      await store.transaction((tx) => tx.effects.postpone(effect, until));
      return;
    }
    if (error instanceof PermanentError) {
      log.error('effect parked', fields);
      await store.transaction((tx) => tx.effects.fail(effect, message, null));
      await report({ type: 'parked', effect, error: message });
      return;
    }
    const attempts = effect.attempts + 1;
    const delay = Math.min(backoff.maxMs, backoff.baseMs * 2 ** effect.attempts);
    log.warn('effect failed; will retry', { ...fields, attempts, retryInMs: delay });
    await store.transaction((tx) => tx.effects.fail(effect, message, new Date(now + delay)));
    if (attempts === FAILING_AFTER) {
      await report({ type: 'failing', effect, error: message, attempts });
    }
  }

  async function report(outcome: EffectOutcome): Promise<void> {
    try {
      await options.onOutcome(outcome);
    } catch (error) {
      log.error('effect outcome handler failed', { type: outcome.type, error: String(error) });
    }
  }

  function notifyIdle(): void {
    if (pumping || running.size > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  return {
    kick,

    hold(ticket) {
      if (held.has(ticket)) return false;
      held.add(ticket);
      return true;
    },

    release(ticket) {
      if (held.delete(ticket)) kick();
    },

    async idle() {
      for (;;) {
        if (pumping || running.size > 0) {
          await new Promise<void>((resolve) => idleWaiters.push(resolve));
          continue;
        }
        if (stopped) return;
        const due = await store.transaction((tx) =>
          tx.effects.due(clock(), held.size < slots ? 1 : Number.MAX_SAFE_INTEGER),
        );
        if (!pumping && running.size === 0 && !due.some((e) => runnable(workerOf(e)))) return;
        kick();
      }
    },

    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (pumping) await pumping;
      await Promise.all(running.values());
    },
  };
}
