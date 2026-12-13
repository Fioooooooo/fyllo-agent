/** Network, rate limit, 5xx, timeout: worth retrying. */
export class TransientError extends Error {
  override readonly name = 'TransientError';
}

/** Invalid input, not found, forbidden: retrying won't help. */
export class PermanentError extends Error {
  override readonly name = 'PermanentError';
}

/** Not now (paused, rate window): reschedule without counting a failure. */
export class Later extends Error {
  override readonly name = 'Later';
  /** When to try again. The dispatcher's default is 30 s. */
  readonly retryAfterMs: number | undefined;

  constructor(message?: string, options?: { retryAfterMs?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/** This store lost the engine lease to another owner; it must stop writing. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
}

/** The message of a thrown value. Internal: not exported from the package. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
