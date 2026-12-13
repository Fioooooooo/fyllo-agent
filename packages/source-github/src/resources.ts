// What a worker reads through the GitHub Source (design 06, "Resources"): an issue as it is
// now, its comments, one comment. Pure: refs parsed here, pages built from REST objects.
import type { ThreadRef } from '@fyllo-agent/core';
import {
  type ItemsPage,
  itemPreview,
  type PageRequest,
  READ_ITEMS_LIMIT,
  READ_ITEMS_MAX,
  type ResourceItem,
  type TextPage,
  textPage,
} from '@fyllo-agent/core/spi';
import { actorOf, labelsOf, threadOf } from './map.js';
import type { GhComment, GhIssue, GhUser } from './types.js';

/** GitHub's largest page of comments. */
export const COMMENTS_PER_PAGE = 100;

type IssueRef =
  | { repo: string; number: number; part: 'issue' }
  | { repo: string; number: number; part: 'comments' }
  | { repo: string; number: number; part: 'comment'; comment: number };

/** `owner/repo#n`, `owner/repo#n/comments`, `owner/repo#n/comment/<id>`, else `undefined`. */
export function parseRef(ref: string): IssueRef | undefined {
  const m = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)(?:\/(comments|comment\/([1-9]\d*)))?$/.exec(ref);
  if (!m) return undefined;
  const repo = m[1] as string;
  const number = Number(m[2]);
  if (!Number.isSafeInteger(number)) return undefined;
  if (m[3] === undefined) return { repo, number, part: 'issue' };
  if (m[3] === 'comments') return { repo, number, part: 'comments' };
  const comment = Number(m[4]);
  return Number.isSafeInteger(comment) ? { repo, number, part: 'comment', comment } : undefined;
}

/** The configured spelling of `repo` when it is a watched repository (case aside), else `undefined`. */
export function watchedRepo(repos: readonly string[], repo: string): string | undefined {
  const name = repo.toLowerCase();
  return repos.find((r) => r.toLowerCase() === name);
}

/** A parsed ref and its watched repository (the configured spelling), else `undefined`. */
export function watchedRef(
  repos: readonly string[],
  ref: string,
): { parsed: IssueRef; repo: string } | undefined {
  const parsed = parseRef(ref);
  const repo = parsed && watchedRepo(repos, parsed.repo);
  return parsed && repo ? { parsed, repo } : undefined;
}

/** The Thread of a ref, for a configured repository (the configured spelling), else `undefined`. */
export function threadOfRef(
  source: string,
  repos: readonly string[],
  ref: string,
): ThreadRef | undefined {
  const watched = watchedRef(repos, ref);
  return watched ? threadOf(source, watched.repo, watched.parsed.number) : undefined;
}

/** A read pointer within this Source. */
export function pointer(source: string, repo: string, number: number, rest = ''): string {
  return `source/${source}/${repo}#${number}${rest}`;
}

/** The hidden marker the Source adds to the agent's messages, so a retried send finds its comment. */
export function messageMarker(messageId: string): string {
  return `<!-- fyllo:message:${messageId} -->`;
}

const MARKER = /\s*<!-- fyllo:message:[^>]*-->\s*$/;

/** A comment's body without the hidden marker the Source adds to the agent's messages. */
function bodyOf(comment: GhComment): string {
  return (comment.body ?? '').replace(MARKER, '');
}

function who(user: GhUser | null): string {
  const actor = actorOf(user);
  return `${actor.name ?? actor.id} (${actor.kind})`;
}

/** The issue now: a header, a blank line, the body. */
export function issuePage(
  source: string,
  repo: string,
  issue: GhIssue,
  page: PageRequest,
): TextPage {
  const header: Record<string, unknown> = {
    number: issue.number,
    title: issue.title,
    state: issue.state,
  };
  if (issue.state_reason) header.stateReason = issue.state_reason;
  if (issue.pull_request !== undefined) header.pullRequest = true;
  Object.assign(header, {
    labels: labelsOf(issue),
    assignees: (issue.assignees ?? []).map((u) => u.login),
    author: who(issue.user),
    created: issue.created_at,
    updated: issue.updated_at,
    comments: issue.comments ?? 0,
    url: issue.html_url,
    read: { comments: pointer(source, repo, issue.number, '/comments') },
  });
  return textPage(`${JSON.stringify(header, null, 2)}\n\n${issue.body ?? ''}`, page);
}

/** One comment now: a header, a blank line, the body. */
export function commentPage(
  source: string,
  repo: string,
  number: number,
  comment: GhComment,
  page: PageRequest,
): TextPage {
  const header = {
    id: comment.id,
    author: who(comment.user),
    created: comment.created_at,
    updated: comment.updated_at,
    url: comment.html_url,
    read: { issue: pointer(source, repo, number) },
  };
  return textPage(`${JSON.stringify(header, null, 2)}\n\n${bodyOf(comment)}`, page);
}

/** Whether a comment belongs to issue `number` of `repo` (its `issue_url`, case aside). */
export function commentOnIssue(comment: GhComment, repo: string, number: number): boolean {
  return comment.issue_url.toLowerCase().endsWith(`/repos/${repo}/issues/${number}`.toLowerCase());
}

/**
 * Which comments a page covers: `[offset, offset + limit)` of `total`, the latest page without
 * an `offset`, and the GitHub pages (1-based, `COMMENTS_PER_PAGE` each) that hold them.
 */
export function commentsWindow(total: number, page: PageRequest) {
  const limit = clamp(page.limit ?? READ_ITEMS_LIMIT, 1, READ_ITEMS_MAX);
  const offset = clamp(page.offset ?? Math.max(0, total - limit), 0, total);
  const end = Math.min(total, offset + limit);
  const pages: number[] = [];
  if (end > offset) {
    const first = Math.floor(offset / COMMENTS_PER_PAGE) + 1;
    const last = Math.floor((end - 1) / COMMENTS_PER_PAGE) + 1;
    for (let p = first; p <= last; p++) pages.push(p);
  }
  return { offset, limit, end, pages };
}

/**
 * The comments page. `fetched` are the comments of `pages`, in order; the window is cut from
 * them. `total` is the issue's count, which may be a little behind or ahead of the list.
 */
export function commentsPage(
  source: string,
  repo: string,
  number: number,
  total: number,
  window: ReturnType<typeof commentsWindow>,
  fetched: GhComment[],
): ItemsPage {
  const start = window.offset - ((window.pages[0] ?? 1) - 1) * COMMENTS_PER_PAGE;
  const items: ResourceItem[] = fetched
    .slice(start, start + (window.end - window.offset))
    .map((c) => {
      const body = bodyOf(c);
      return {
        id: String(c.id),
        at: new Date(c.created_at),
        from: who(c.user),
        kind: c.updated_at !== c.created_at ? 'comment (edited)' : 'comment',
        text: itemPreview(body),
        read: pointer(source, repo, number, `/comment/${c.id}`),
      };
    });
  const page: ItemsPage = { offset: window.offset, total, items };
  if (window.offset + items.length < total && items.length > 0) {
    page.next = window.offset + items.length;
  }
  return page;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
