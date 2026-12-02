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
}
