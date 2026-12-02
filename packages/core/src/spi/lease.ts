import { LeaseLostError } from './errors.js';
import type { Lease, LeaseOptions } from './store.js';

/** What a store provides so `holdLease` can run the lease protocol on it. */
export interface LeaseBackend {
  /**
   * Atomically: if the lease `name` is free, expired at `now`, or already held by `owner`,
   * set it to `owner` until `expiresAt` and return `true`; otherwise return `false`.
   */
  claim(name: string, owner: string, expiresAt: Date, now: Date): Promise<boolean>;
  /** Deletes the lease if `owner` holds it. */
  release(name: string, owner: string): Promise<void>;
}

/** A held lease, plus what the store needs for fencing. */
export interface HeldLease extends Lease {
  /** Called by the store's fencing check when it finds another owner. */
  markLost(): void;
  /** `held` until another owner takes it (`lost`) or it is disposed (`released`). */
  readonly state: 'held' | 'lost' | 'released';
}

/**
 * The lease protocol for store implementers (design 02, "the lease"): poll until the lease is
 * claimed, then renew it every `ttlMs / 3`. A renewal that finds another owner marks it lost.
 * Waiting keeps the process alive (a standby's `await start()` must not let Node exit); the
 * renewal timer of a held lease is unref'd, so it never keeps a process alive on its own.
 */
export async function holdLease(
  name: string,
  options: LeaseOptions,
  backend: LeaseBackend,
  clock: () => Date = () => new Date(),
): Promise<HeldLease> {
  const { owner, ttlMs, signal } = options;
  if (!(ttlMs > 0)) throw new RangeError('ttlMs must be positive');
  const interval = Math.max(1, Math.floor(ttlMs / 3));
  const claim = () => {
    const now = clock();
    return backend.claim(name, owner, new Date(now.getTime() + ttlMs), now);
  };

  while (!(await claim())) {
    signal?.throwIfAborted();
    await sleep(interval, signal);
  }
  signal?.throwIfAborted();

  let state: HeldLease['state'] = 'held';
  let resolveLost!: () => void;
  const lost = new Promise<void>((resolve) => {
    resolveLost = resolve;
  });
  const markLost = () => {
    if (state !== 'held') return;
    state = 'lost';
    clearInterval(timer);
    resolveLost();
  };
  const timer = setInterval(() => {
    claim().then(
      (ok) => {
        if (!ok) markLost();
      },
      () => {
        // A failed renewal is retried on the next tick; fencing catches a takeover meanwhile.
      },
    );
  }, interval);
  timer.unref?.();

  return {
    name,
    owner,
    lost,
    markLost,
    get state() {
      return state;
    },
    async dispose() {
      if (state !== 'held') return;
      state = 'released';
      clearInterval(timer);
      await backend.release(name, owner);
    },
  };
}

/**
 * Fencing for store implementers: throws `LeaseLostError` when one of `leases` was lost, or is
 * now held by another owner (which marks it lost). Released leases are skipped.
 */
export async function checkFence(
  leases: Iterable<HeldLease>,
  holder: (name: string) => Promise<string | undefined>,
): Promise<void> {
  for (const lease of leases) {
    if (lease.state === 'released') continue;
    if (lease.state === 'lost') {
      throw new LeaseLostError(`lease '${lease.name}' is no longer held by '${lease.owner}'`);
    }
    if ((await holder(lease.name)) !== lease.owner) {
      lease.markLost();
      throw new LeaseLostError(`lease '${lease.name}' was taken over; '${lease.owner}' lost it`);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
  });
}
