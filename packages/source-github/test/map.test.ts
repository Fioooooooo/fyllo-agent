import { describe, expect, test } from 'vitest';
import {
  actorOf,
  commentTrigger,
  eventTrigger,
  labelsOf,
  type MapContext,
  mentions,
  openedTrigger,
} from '../src/map.js';
import type { GhIssue } from '../src/types.js';

const ctx: MapContext = { source: 'gh', repo: 'acme/app', mentions: ['@fyllo'] };
const qa = { id: 7, login: 'qa1', type: 'User' };
const issue: GhIssue = {
  id: 1001,
  number: 12,
  title: 'Login fails',
  body: 'Steps: …',
  user: qa,
  labels: [{ name: 'bug' }, 'ui'],
  state: 'open',
  html_url: 'https://github.com/acme/app/issues/12',
  created_at: '2026-12-01T09:00:00Z',
  updated_at: '2026-12-01T09:05:00Z',
};
const common = {
  repo: 'acme/app',
  number: 12,
  title: 'Login fails',
  url: 'https://github.com/acme/app/issues/12',
  state: 'open',
  labels: ['bug', 'ui'],
  author: 'qa1',
};

describe('mapping', () => {
  test('issue.opened: id from the issue, the title, title and body as text, thread and reply address', () => {
    expect(openedTrigger(ctx, issue)).toEqual({
      id: 'gh:acme/app#12',
      kind: 'issue.opened',
      threads: ['gh:acme/app#12'],
      actor: { id: 'qa1', kind: 'human', name: 'qa1' },
      addressed: null,
      title: 'Login fails',
      text: 'Login fails\n\nSteps: …',
      at: new Date('2026-12-01T09:00:00Z'),
      replyTo: [{ source: 'gh', target: 'acme/app#12' }],
      data: common,
    });
    expect(openedTrigger(ctx, { ...issue, body: null }).text).toBe('Login fails');
  });

  test("issue.comment: id from the comment, the issue's title; a mention addresses the agent", () => {
    const t = commentTrigger(ctx, issue, {
      id: 555,
      body: '@fyllo can you look?',
      user: { id: 9, login: 'dev', type: 'User' },
      html_url: 'https://github.com/acme/app/issues/12#issuecomment-555',
      issue_url: 'https://api.github.com/repos/acme/app/issues/12',
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
    });
    expect(t).toMatchObject({
      id: 'gh:comment/555',
      kind: 'issue.comment',
      addressed: 'mention',
      title: 'Login fails',
      text: '@fyllo can you look?',
      at: new Date('2026-12-01T10:00:00Z'),
      data: {
        ...common,
        comment: 555,
        url: 'https://github.com/acme/app/issues/12#issuecomment-555',
      },
    });
  });

  test("issue events: labeled, unlabeled, closed, reopened, with the issue's title; others are skipped", () => {
    const ev = (event: string, extra = {}) => ({
      id: 31,
      event,
      actor: qa,
      created_at: '2026-12-01T11:00:00Z',
      ...extra,
    });
    expect(eventTrigger(ctx, issue, ev('labeled', { label: { name: 'bug' } }))).toMatchObject({
      id: 'gh:event/31',
      kind: 'issue.labeled',
      title: 'Login fails',
      text: 'labeled bug',
      addressed: null,
      data: { ...common, label: 'bug' },
    });
    expect(eventTrigger(ctx, issue, ev('unlabeled', { label: { name: 'ui' } }))?.kind).toBe(
      'issue.unlabeled',
    );
    expect(
      eventTrigger(ctx, issue, ev('closed', { state_reason: 'completed' }))?.data,
    ).toMatchObject({ stateReason: 'completed' });
    expect(eventTrigger(ctx, issue, ev('reopened'))?.kind).toBe('issue.reopened');
    expect(eventTrigger(ctx, issue, ev('renamed'))).toBeUndefined();
    expect(eventTrigger(ctx, issue, ev('assigned'))).toBeUndefined();
  });

  test('mentions: whole handle, any case, not inside words, emails or longer handles', () => {
    expect(mentions('@fyllo fix it', ['@fyllo'])).toBe(true);
    expect(mentions('hey @Fyllo, please', ['fyllo'])).toBe(true);
    expect(mentions('(@fyllo)', ['@fyllo'])).toBe(true);
    expect(mentions('@fyllo-dev please', ['@fyllo'])).toBe(false);
    expect(mentions('me@fyllo.dev', ['@fyllo'])).toBe(false);
    expect(mentions('fyllo please', ['@fyllo'])).toBe(false);
    expect(mentions('@fyllo[bot] go', ['@fyllo[bot]'])).toBe(true);
    expect(mentions('anything', ['@'])).toBe(false);
  });

  test('actors: bots by user type; a deleted user is ghost', () => {
    expect(actorOf({ id: 1, login: 'renovate[bot]', type: 'Bot' })).toEqual({
      id: 'renovate[bot]',
      kind: 'bot',
      name: 'renovate[bot]',
    });
    expect(actorOf({ id: 2, login: 'Copilot', type: 'Bot' }).kind).toBe('bot');
    expect(actorOf(null)).toEqual({ id: 'ghost', kind: 'human', name: 'ghost' });
  });

  test('labels: strings or objects', () => {
    expect(labelsOf({ ...issue, labels: ['a', { name: 'b' }, {}] })).toEqual(['a', 'b']);
  });
});
