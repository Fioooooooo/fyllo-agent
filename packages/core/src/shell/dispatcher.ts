import type { EffectKind } from '../core/effects.js';
import { Later, LeaseLostError, PermanentError } from '../spi/errors.js';
import type { Logger } from '../spi/logger.js';
import type { Store, StoredEffect } from '../spi/store.js';

/** Runs one effect. Throw `Later`, `PermanentError` or anything else (transient). */
export type EffectHandler = (effect: StoredEffect) => Promise<void>;

/** What the dispatcher reports about an effect, after the store has recorded it. */
export type EffectOutcome =
  /** Parked: it won't run again unless re-enqueued. */
  | { type: 'parked'; effect: StoredEffect; error: string }
  /** Failed 3 times in a row; it keeps retrying. */
  | { type: 'failing'; effect: StoredEffect; error: string; attempts: number }
  /** Succeeded after it was reported as `failing`. */
  | { type: 'recovered'; effect: StoredEffect };

export interface DispatcherOptions {
  store: Store;
  clock: () => Date;
  handlers: Record<EffectKind, EffectHandler>;
  /** Called after the store recorded an outcome. Must not throw. */
  onOutcome(outcome: EffectOutcome): Promise<void>;
  log: Logger;
  /** Effects running at once. Default 8. */
  concurrency?: number;
  /** Backoff for transient failures: `min(maxMs, baseMs · 2^attempts)`. Default 1 s, 5 min. */
  backoff?: { baseMs: number; maxMs: number };
  /** Delay for a `Later` without `retryAfterMs`. Default 30 s. */
  laterMs?: number;
}

/** Consecutive transient failures that make an effect Attention (design 04). */
export const FAILING_AFTER = 3;

export interface Dispatcher {
  /** Look for due effects now (after a commit that enqueued some). */
  kick(): void;
  /** Resolves when no effect is running and none is due now. */
  idle(): Promise<void>;
  /** Stops starting effects and waits for running ones. */
  stop(): Promise<void>;
}

/**
 * The effect dispatcher (design 04, "Durability: the effect queue"). Effects run concurrently
 * up to `concurrency`; the store's `due` keeps rows with the same `orderKey` in sequence.
 * A timer wakes it at the earliest `dueAt`.
 */
export function createDispatcher(options: DispatcherOptions): Dispatcher {
  const { store, clock, handlers, log } = options;
  const concurrency = options.concurrency ?? 8;
  const backoff = options.backoff ?? { baseMs: 1000, maxMs: 300_000 };
  const laterMs = options.laterMs ?? 30_000;

  const running = new Map<string, Promise<void>>();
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
    const due = await store.transaction((tx) => tx.effects.due(now, free + running.size));
    for (const effect of due) {
      if (running.size >= concurrency || stopped) break;
      if (running.has(id(effect))) continue;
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
          running.delete(id(effect));
          kick();
        });
      running.set(id(effect), run);
    }
    await schedule();
  }

  /** Arms the timer for the earliest future `dueAt`. Due rows wait for a running effect's kick. */
  async function schedule(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const next = await store.transaction((tx) => tx.effects.nextDueAt());
    if (!next) return;
    const delay = next.getTime() - clock().getTime();
    if (delay <= 0) return;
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

    async idle() {
      for (;;) {
        if (pumping || running.size > 0) {
          await new Promise<void>((resolve) => idleWaiters.push(resolve));
          continue;
        }
        if (stopped) return;
        const due = await store.transaction((tx) => tx.effects.due(clock(), 1));
        if (due.length === 0 && !pumping && running.size === 0) return;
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
