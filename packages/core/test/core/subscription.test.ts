import { expect, test } from 'vitest';
import type { Command } from '../../src/core/commands.js';
import type { ThreadRef } from '../../src/domain/common.js';
import { emptyState, receiveCmd, report, run, TICKET, ticketOf } from '../helpers/fixtures.js';

const thread = 'chat:context';
const follow = (ref: ThreadRef = thread): Command => ({
  type: 'ThreadFollowed',
  ticket: TICKET,
  thread: ref,
});
const unfollow = (ref: ThreadRef = thread): Command => ({
  type: 'ThreadUnfollowed',
  ticket: TICKET,
  thread: ref,
});
const origin = receiveCmd('!echo hi', { links: [thread] });

test('ended tickets cannot change subscriptions', () => {
  const end = report({ state: 'dropped', stage: 'gave_up' });
  for (const commands of [
    [origin, end, follow()],
    [origin, follow(), end, unfollow()],
  ]) {
    const { last } = run(emptyState(), commands);
    expect(last.reply).toMatchObject({ type: 'subscription', ok: false });
    expect(last.changes).toMatchObject({ tickets: [], threads: [] });
  }
});

test('context follows and unfollows are atomic, idempotent and preserve other subscribers', () => {
  const { state, last } = run(emptyState(), [
    origin,
    receiveCmd('!echo elsewhere', { threads: [thread] }),
    follow(),
    follow(),
  ]);
  expect(last.reply).toEqual({ type: 'subscription', ok: true });
  expect(last.changes).toMatchObject({ tickets: [], threads: [] });
  expect(ticketOf(state).threads).toEqual([
    { thread: 'chat:general', kind: 'owner' },
    { thread, kind: 'context' },
  ]);
  const owner = state.threads.get(thread)?.subscriptions[0];
  expect(owner?.kind).toBe('owner');
  expect(state.threads.get(thread)?.subscriptions).toEqual([
    owner,
    { ticket: TICKET, kind: 'context' },
  ]);
  const removed = run(state, [unfollow(), unfollow()]);
  expect(removed.last.reply).toEqual({ type: 'subscription', ok: true });
  expect(removed.last.changes).toMatchObject({ tickets: [], threads: [] });
  expect(ticketOf(removed.state).threads).toEqual([{ thread: 'chat:general', kind: 'owner' }]);
  expect(removed.state.threads.get(thread)?.subscriptions).toEqual([owner]);
});

test('owner Threads cannot be removed or downgraded', () => {
  const { state, last } = run(emptyState(), [
    origin,
    follow('chat:general'),
    unfollow('chat:general'),
  ]);
  expect(last.reply).toMatchObject({ type: 'subscription', ok: false });
  expect(ticketOf(state).threads).toEqual([{ thread: 'chat:general', kind: 'owner' }]);
  expect(state.threads.get('chat:general')?.subscriptions).toEqual([
    { ticket: TICKET, kind: 'owner' },
  ]);
});

test('a Trigger on both context and owner Threads arrives once and stays owned', () => {
  const { state, last } = run(emptyState(), [
    origin,
    follow(),
    receiveCmd('!echo again', { threads: [thread, 'chat:general'] }),
  ]);
  expect(last.changes.dispositions[0]).toMatchObject({ deliveredTo: [TICKET], ownedBy: TICKET });
  expect(ticketOf(state).inputs).toHaveLength(1);
  expect(state.tickets.size).toBe(1);
});

test('a delivered Input may link a new Thread without automatically subscribing to it', () => {
  const { state } = run(emptyState(), [
    receiveCmd('!echo hi'),
    receiveCmd('see context', { links: [thread] }),
  ]);
  expect(state.threads.has(thread)).toBe(false);
  const { last } = run(state, [follow()]);
  expect(last.reply).toEqual({ type: 'subscription', ok: true });
  expect(last.changes.threads).toMatchObject([
    { id: thread, triggers: [], subscriptions: [{ ticket: TICKET, kind: 'context' }] },
  ]);
});

test('guessed, foreign and another Ticket’s links give no access', () => {
  const { state } = run(emptyState(), [
    receiveCmd('!echo hi', { links: ['mail:context'] }),
    receiveCmd('!echo elsewhere', { threads: ['chat:other'], links: [thread] }),
  ]);
  for (const ref of ['chat:other', 'mail:context', thread] as const) {
    const { last } = run(state, [follow(ref)]);
    expect(last.reply).toEqual({ type: 'subscription', ok: false, reason: 'not a linked Thread' });
    expect(last.changes).toMatchObject({ tickets: [], threads: [] });
  }
});
