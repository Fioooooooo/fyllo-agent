// REST objects → Triggers. Pure: everything the Source emits is built here, from REST objects
// only, so polling and webhook nudges produce the same ids (design 06, "The GitHub Source").
import type { Actor, ThreadRef, TriggerId, TriggerInput } from '@fyllo-agent/core';
import type { GhComment, GhIssue, GhIssueEvent, GhUser } from './types.js';

/** Issue events that become Triggers, with their Trigger kinds. */
export const EVENT_KINDS: Readonly<Record<string, string>> = {
  labeled: 'issue.labeled',
  unlabeled: 'issue.unlabeled',
  closed: 'issue.closed',
  reopened: 'issue.reopened',
};

export interface MapContext {
  /** The Source id: the prefix of every Trigger id and thread ref. */
  source: string;
  /** `owner/repo`. */
  repo: string;
  /** Handles that address the agent, with or without the leading `@`. */
  mentions: readonly string[];
}

export function threadOf(source: string, repo: string, number: number): ThreadRef {
  return `${source}:${repo}#${number}`;
}

export function labelsOf(issue: GhIssue): string[] {
  return issue.labels
    .map((l) => (typeof l === 'string' ? l : l.name))
    .filter((name): name is string => typeof name === 'string');
}

/** Whether `text` mentions one of `handles` as a whole word (`@fyllo`, not `@fyllo-dev`). */
export function mentions(text: string, handles: readonly string[]): boolean {
  return handles.some((handle) => {
    const name = handle.replace(/^@/, '');
    if (name === '') return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\w@/.-])@${escaped}(?![\\w-])`, 'i').test(text);
  });
}

export function actorOf(user: GhUser | null): Actor {
  if (!user) return { id: 'ghost', kind: 'human', name: 'ghost' };
  return { id: user.login, kind: user.type === 'Bot' ? 'bot' : 'human', name: user.login };
}

function common(ctx: MapContext, issue: GhIssue): Record<string, unknown> {
  return {
    repo: ctx.repo,
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state,
    labels: labelsOf(issue),
    author: issue.user?.login ?? 'ghost',
  };
}

function base(
  ctx: MapContext,
  issue: GhIssue,
  id: string,
  kind: string,
  actor: GhUser | null,
  text: string,
  at: string,
  data: Record<string, unknown>,
): TriggerInput {
  return {
    id: `${ctx.source}:${id}` as TriggerId,
    kind,
    threads: [threadOf(ctx.source, ctx.repo, issue.number)],
    actor: actorOf(actor),
    addressed: mentions(text, ctx.mentions) ? 'mention' : null,
    title: issue.title,
    text,
    at: new Date(at),
    replyTo: [{ source: ctx.source, target: `${ctx.repo}#${issue.number}` }],
    data: { ...common(ctx, issue), ...data },
  };
}

export function openedTrigger(ctx: MapContext, issue: GhIssue): TriggerInput {
  const body = issue.body?.trim() ?? '';
  const text = body ? `${issue.title}\n\n${body}` : issue.title;
  return base(
    ctx,
    issue,
    `${ctx.repo}#${issue.number}`,
    'issue.opened',
    issue.user,
    text,
    issue.created_at,
    {},
  );
}

export function commentTrigger(ctx: MapContext, issue: GhIssue, comment: GhComment): TriggerInput {
  return base(
    ctx,
    issue,
    `comment/${comment.id}`,
    'issue.comment',
    comment.user,
    comment.body ?? '',
    comment.created_at,
    { comment: comment.id, url: comment.html_url },
  );
}

/** `undefined` for event types that don't become Triggers (`renamed`, `assigned`, …). */
export function eventTrigger(
  ctx: MapContext,
  issue: GhIssue,
  event: GhIssueEvent,
): TriggerInput | undefined {
  const kind = EVENT_KINDS[event.event];
  if (!kind) return undefined;
  const data: Record<string, unknown> = {};
  let text = event.event;
  if (event.label?.name !== undefined) {
    data.label = event.label.name;
    text = `${event.event} ${event.label.name}`;
  }
  if (event.state_reason) data.stateReason = event.state_reason;
  const trigger = base(
    ctx,
    issue,
    `event/${event.id}`,
    kind,
    event.actor,
    text,
    event.created_at,
    data,
  );
  trigger.addressed = null; // a label or state change addresses nobody
  return trigger;
}
