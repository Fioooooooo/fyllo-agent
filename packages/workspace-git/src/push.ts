// Pushing a ticket's branch through a bundle (design 02, "Pushing", v0.26). The host never reads
// a checkout as a repository: a fetch from a local repository follows its `gitdir:` file and
// `objects/info/alternates` to other repositories. The workspace makes a bundle where its
// commands run; the host copies the file out with the file tools' checks and fetches from the
// copy, which is only data.
import { open } from 'node:fs/promises';
import { locate, openInside, PathRefused } from './paths.js';

/** Where the workspace writes the bundle, relative to the ticket's home. */
export const PUSH_BUNDLE = '.fyllo/push.bundle';
/** The largest bundle the host copies out. */
export const PUSH_BUNDLE_MAX_BYTES = 1024 * 1024 * 1024;

export type GitPushErrorCode =
  /** The ticket has no checkout (never prepared, or destroyed). */
  | 'no_checkout'
  /** The branch has no commits beyond the base. */
  | 'nothing_to_push'
  /** The remote branch has commits the ticket's branch doesn't (or history was rewritten). */
  | 'not_fast_forward'
  /** The workspace couldn't make the bundle, or it is missing, refused or too big. */
  | 'bundle'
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
 * Copies the bundle from the ticket's home to `dest` (outside every container): opened without
 * following a final symlink, the opened file checked to be inside `home`, at most `max` bytes.
 */
export async function copyBundle(
  home: string,
  dest: string,
  max = PUSH_BUNDLE_MAX_BYTES,
): Promise<void> {
  let source: Awaited<ReturnType<typeof openInside>>;
  try {
    source = await openInside(await locate(home, PUSH_BUNDLE), 'read');
  } catch (e) {
    if (e instanceof PathRefused) throw new GitPushError('bundle', `the bundle: ${e.message}`);
    throw e;
  }
  const target = await open(dest, 'w', 0o600);
  try {
    if (!(await source.stat()).isFile()) {
      throw new GitPushError('bundle', 'the bundle is not a regular file');
    }
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > max) {
        throw new GitPushError('bundle', `the bundle is larger than ${max} bytes`);
      }
      await target.write(buffer, 0, bytesRead);
    }
  } finally {
    await source.close();
    await target.close();
  }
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
