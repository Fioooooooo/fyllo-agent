// The effect dispatcher inside createFramework (design 04, "Durability: the effect queue"):
// retries with backoff, Later, parking, failures on the ticket, health, concurrency, order.
import {
  activityOf,
  type DomainEvent,
  type OutboundMessage,
  type SendResult,
  type SessionSpec,
  type Ticket,
  TransientError,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { now, setup } from './helpers/framework-fixtures.js';

const at = (ms: number) => new Date(now.getTime() + ms);
const health = (events: DomainEvent[]) =>
  events.flatMap((e) => (e.type === 'health' ? [[e.component, e.status]] : []));

/** Fails the first `n` sends with `fail`, then succeeds. */
function failing(n: number, fail: () => SendResult | Promise<SendResult>) {
  let calls = 0;
  return {
    calls: () => calls,
    result: (m: OutboundMessage): SendResult | Promise<SendResult> =>
      ++calls <= n ? fail() : { ok: true, messageId: m.id },
  };
}

describe('effect dispatcher', () => {
  test('a transient failure retries with exponential backoff', async () => {
    const send = failing(2, () => ({ ok: false, retry: true, reason: 'chat down' }));
    const { framework, src, store, advance } = setup({ sendResult: send.result });
    await framework.start();
    await src.say('!echo hi'); // the ack is the only message
    await framework.settle();
    expect(send.calls()).toBe(1);
    expect(store.snapshot().effects.find((e) => e.kind === 'send_message')).toMatchObject({
      attempts: 1,
      dueAt: at(1000),
      lastError: 'TransientError: chat down',
    });

    advance(999);
    await framework.settle();
    expect(send.calls()).toBe(1);
    advance(1);
    await framework.settle();
    expect(send.calls()).toBe(2); // second failure: next try after 2 s
    advance(2000);
    await framework.settle();
    expect(send.calls()).toBe(3);
    expect(store.snapshot().effects.filter((e) => e.kind === 'send_message')).toEqual([]);
    // Two failures are not Attention yet.
    expect(store.snapshot().tickets[0]?.effectFailures).toEqual([]);
  });

  test('any error a Source throws counts as transient', async () => {
    const send = failing(1, () => {
      throw new Error('socket hang up');
    });
    const { framework, src, store, advance } = setup({ sendResult: send.result });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    expect(store.snapshot().effects.find((e) => e.kind === 'send_message')).toMatchObject({
      attempts: 1,
      lastError: 'Error: socket hang up',
    });
    advance(1000);
    await framework.settle();
    expect(send.calls()).toBe(2);
  });

  test('3 failures in a row make it Attention on the ticket; success clears it', async () => {
    const send = failing(3, () => ({ ok: false, retry: true, reason: 'chat down' }));
    const { framework, src, store, events, advance } = setup({ sendResult: send.result });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    for (const ms of [1000, 2000]) {
      advance(ms);
      await framework.settle();
    }
    let ticket = store.snapshot().tickets[0] as Ticket;
    expect(ticket.effectFailures).toMatchObject([
      { kind: 'send_message', error: 'TransientError: chat down', permanent: false },
    ]);
    expect(activityOf(ticket)).toBe('needs_person/blocked');
    expect(health(events)).toEqual([['effect:send_message', 'degraded']]);

    advance(4000);
    await framework.settle();
    ticket = store.snapshot().tickets[0] as Ticket;
    expect(ticket.effectFailures[0]?.resolvedAt).toEqual(at(7000));
    expect(activityOf(ticket)).not.toBe('needs_person/blocked');
    expect(health(events)).toEqual([
      ['effect:send_message', 'degraded'],
      ['effect:send_message', 'ok'],
    ]);
  });

  test('backoff is capped', async () => {
    const send = failing(100, () => ({ ok: false, retry: true, reason: 'down' }));
    const { framework, src, store, advance } = setup({
      sendResult: send.result,
      effects: { backoff: { baseMs: 1000, maxMs: 5000 } },
    });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    for (const ms of [1000, 2000, 4000, 5000]) {
      advance(ms);
      await framework.settle();
    }
    const row = store.snapshot().effects.find((e) => e.kind === 'send_message');
    expect(row?.attempts).toBe(5);
    expect(row?.dueAt).toEqual(at(1000 + 2000 + 4000 + 5000 + 5000));
  });

  test('a destination that is gone parks the message: Attention and health error', async () => {
    const { framework, src, store, events } = setup({
      sendResult: () => ({ ok: false, retry: false, gone: true, reason: 'channel deleted' }),
    });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    const snap = store.snapshot();
    expect(snap.effects.filter((e) => e.kind === 'send_message')).toMatchObject([
      { dueAt: null, attempts: 1, lastError: 'PermanentError: channel deleted' },
    ]);
    expect(snap.tickets[0]?.effectFailures).toMatchObject([
      { kind: 'send_message', permanent: true, error: 'PermanentError: channel deleted' },
    ]);
    expect(health(events)).toEqual([['effect:send_message', 'error']]);
  });

  test('Later postpones without counting a failure', async () => {
    const { Later } = await import('@fyllo-agent/core');
    const send = failing(1, () => {
      throw new Later('rate window', { retryAfterMs: 10_000 });
    });
    const { framework, src, store, advance } = setup({ sendResult: send.result });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    expect(store.snapshot().effects.find((e) => e.kind === 'send_message')).toMatchObject({
      attempts: 0,
      dueAt: at(10_000),
    });
    advance(10_000);
    await framework.settle();
    expect(send.calls()).toBe(2);
    expect(store.snapshot().tickets[0]?.effectFailures).toEqual([]);
  });

  test('effects run concurrently: a slow launch does not hold up another ticket', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { framework, src, rt } = setup({
      onOpen: async (spec: SessionSpec) => {
        if (spec.key === 'worker:id-1') await held;
      },
    });
    await framework.start();
    await src.say('!echo one', { threads: ['cli:a'], replyTo: [{ source: 'cli', target: 'a' }] });
    await src.say('!echo two', { threads: ['cli:b'], replyTo: [{ source: 'cli', target: 'b' }] });
    await expect.poll(() => rt.sessions.size).toBe(1); // the second ticket launched
    expect(src.sent.map((m) => m.to.target)).toEqual(expect.arrayContaining(['a', 'b']));
    expect([...rt.sessions.keys()]).toEqual(['worker:id-5']);
    release();
    await framework.settle();
    expect(rt.sessions.has('worker:id-1')).toBe(true);
  });

  test('an Input that arrives during the launch reaches the worker after its card', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { framework, src, rt } = setup({ onOpen: () => held });
    await framework.start();
    await src.say('!echo hi');
    await expect.poll(() => src.sent.length).toBe(1); // the ack; the launch is held
    await src.say('one more thing'); // owned by the ticket; queued for the pending assignment
    release();
    await framework.settle();
    expect(rt.sent.map((m) => m.id)).toEqual(['card:id-2', expect.any(String)]);
    expect(JSON.parse(rt.sent[1]?.text as string).input.text).toBe('one more thing');
  });

  test('a due effect runs from the timer, without a kick', async () => {
    const send = failing(1, () => {
      throw new TransientError('blip');
    });
    // A real clock here, so the dispatcher's own timer has to fire.
    const { createFramework, allowlistGate } = await import('@fyllo-agent/core');
    const { memoryStore } = await import('../src/memory-store.js');
    const { recordingSource, stubRuntime, playbook } = await import(
      './helpers/framework-fixtures.js'
    );
    const src = recordingSource(send.result);
    const framework = createFramework({
      store: memoryStore(),
      runtime: stubRuntime().runtime,
      sources: [src.source],
      gate: allowlistGate({ cli: { humans: ['alice'] } }),
      playbooks: [playbook],
      effects: { backoff: { baseMs: 30, maxMs: 30 } },
    });
    await framework.start();
    await src.say('!echo hi');
    await expect.poll(() => send.calls(), { timeout: 2000 }).toBe(2);
    await framework.stop();
  });
});

describe('outbox', () => {
  test('a sent message is marked sent in the ledger with the id the Source gave it', async () => {
    const { framework, src, store } = setup({
      sendResult: (m) => ({ ok: true, messageId: `src-${m.id}` }),
    });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    expect(store.snapshot().tickets[0]?.messages).toMatchObject([
      { text: 'On it: !echo hi', status: 'sent', sourceMessageId: `src-${src.sent[0]?.id}` },
    ]);
  });

  test('a repeated report message is not posted; the worker is told', async () => {
    const { framework, src, rt } = setup();
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    const report = (rt.sessions.get('worker:id-1') as SessionSpec).tools[0];
    const args = { state: 'blocked', summary: 's', message: 'Need access to the repo' };
    await report?.invoke(args);
    const second = await report?.invoke(args);
    await framework.settle();
    expect(second?.text).toBe(
      'Report accepted. Stage: received. Ticket: open. Your message was not posted again: people already received the same text.',
    );
    expect(src.sent.map((m) => m.text)).toEqual(['On it: !echo hi', 'Need access to the repo']);
  });

  test('gone counts as permanent even when the Source says retry', async () => {
    const { framework, src, store } = setup({
      sendResult: () => ({ ok: false, retry: true, gone: true, reason: 'archived' }),
    });
    await framework.start();
    await src.say('!echo hi');
    await framework.settle();
    expect(store.snapshot().tickets[0]?.messages[0]?.status).toBe('failed');
  });
});
