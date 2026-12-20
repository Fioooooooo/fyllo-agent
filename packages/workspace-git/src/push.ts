// Pushing a ticket's branch (design 02, "Pushing"): the host fetches the branch from the
// checkout into a private ref of the mirror and pushes it from there with credentials, so no
// credentials reach the checkout.

export type GitPushErrorCode =
  /** The ticket has no checkout (never prepared, or destroyed). */
  | 'no_checkout'
  /** The branch has no commits beyond the base. */
  | 'nothing_to_push'
  /** The remote branch has commits the ticket's branch doesn't (or history was rewritten). */
  | 'not_fast_forward'
  /** The branch couldn't be read from the checkout. */
  | 'fetch'
  /** The repository refused it for another reason (a protected branch, a hook). */
  | 'rejected';

/** A push that failed for a reason the worker can act on. */
export class GitPushError extends Error {
  readonly code: GitPushErrorCode;
  override readonly name = 'GitPushError';

  constructor(code: GitPushErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** What `push` did. */
export interface GitPushResult {
  repository: string;
  /** The repository pushed to. */
  url: string;
  branch: string;
  /** The commit the remote branch now points to. */
  commit: string;
  /** The branch didn't exist on the remote before. */
  created: boolean;
  /** The remote branch already pointed to `commit`; nothing was sent. */
  upToDate: boolean;
}

/**
 * The outcome of `git push --porcelain` for one ref: `*` new, ` ` fast-forward, `=` up to date,
 * `!` rejected (with its reason).
 */
export function porcelainOutcome(
  stdout: string,
): { flag: '*' | ' ' | '=' | '+' | '-' | '!'; summary: string } | undefined {
  for (const line of stdout.split('\n')) {
    const m = /^([*+\- =!])\t[^\t]+\t(.*)$/.exec(line);
    if (m) return { flag: m[1] as '*' | ' ' | '=' | '+' | '-' | '!', summary: m[2] as string };
  }
  return undefined;
}
