// M0 acceptance: scripted scenarios run end to end (CLI Source → engine → fake runtime → CLI)
// with no tokens.
import { PassThrough } from 'node:stream';
import { activityOf, allowlistGate, createFramework, type Ticket } from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { cliSource } from '../src/cli-source.js';
import { fakeRuntime, type Turn, type TurnView } from '../src/fake-runtime.js';
import type { Harness } from '../src/harness.js';
import { memoryStore } from '../src/memory-store.js';
import { echoPlaybook } from '../src/playbooks/echo.js';
import { card, done, echoTurn, useHarness } from './helpers/run-fixtures.js';

const start = useHarness();

const input = (view: TurnView) => card(view).input;

/** A worker that echoes the text after "!echo" and finishes when the person replies. */
const echoWorker: Turn[] = [echoTurn, [done]];

const ticketOn = (harness: Harness, thread: string) =>
  harness.store
    .snapshot()
    .tickets.find((t) => t.threads.some((s) => s.thread === thread)) as Ticket;

describe('M0 walking skeleton', () => {
  test('!echo → worker reports → reply on the CLI → follow-up → done', async () => {
    const h = await start({ playbooks: [echoPlaybook], scripts: [echoWorker] });

    expect(await h.say('!echo hello world')).toBe('accepted');
    expect(h.cli.sent).toMatchObject([
      { to: { source: 'cli', target: 'main' }, text: 'hello world' },
    ]);

    await h.say('thanks!');
    const session = h.runtime.session('worker:id-1');
    expect(session?.turns[1]?.messages.map((m) => JSON.parse(m.text).input.text)).toEqual([
      'thanks!',
    ]);
    const snap = h.store.snapshot();
    expect(snap.tickets[0]).toMatchObject({ status: 'ended', outcome: 'done', stage: 'done' });
    expect(session?.closed).toBe(true);
    expect(snap.effects).toEqual([]);
    expect(h.runtime.unscripted()).toEqual([]);
  });

  test('two tickets on two threads run side by side; follow-ups reach only their own ticket', async () => {
    const h = await start({ playbooks: [echoPlaybook], scripts: [echoWorker, echoWorker] });

    await h.say('#a !echo one');
    await h.say('#b !echo two');
    expect(h.cli.sent.map((m) => [m.to.target, m.text])).toEqual([
      ['a', 'one'],
      ['b', 'two'],
    ]);

    await h.say('#a thanks');
    expect(ticketOn(h, 'cli:a')).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(ticketOn(h, 'cli:b')).toMatchObject({ status: 'open', stage: 'echoed' });
    expect(ticketOn(h, 'cli:b').inputs).toEqual([]);
  });

  test('a person typing a line on the input stream reaches the agent and sees the reply', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let written = '';
    output.on('data', (chunk) => {
      written += chunk;
    });
    const runtime = fakeRuntime({ scripts: [echoWorker] });
    const framework = createFramework({
      store: memoryStore(),
      runtime,
      sources: [cliSource({ input, output })],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [echoPlaybook],
    });
    await framework.start();
    input.write('!echo typed by hand\n');
    await expect.poll(() => written, { timeout: 2000 }).toBe('[agent #main] typed by hand\n');
    await framework.stop();
  });
});

describe('runtime errors', () => {
  test('a transient error: a fresh session after the backoff, with a recovery note', async () => {
    const h = await start({
      playbooks: [echoPlaybook],
      scripts: [
        [[{ error: 'rate limited' }]],
        [(view) => [...echoTurn({ ...view, messages: view.messages.slice(0, 1) })]],
      ],
    });
    await h.say('!echo again');
    expect(h.runtime.sessions).toHaveLength(1);
    expect(h.store.snapshot().tickets[0]?.assignments.map((a) => a.endReason)).toEqual([
      'retry',
      undefined,
    ]);

    h.advance(10_000);
    await h.settle();
    const fresh = h.runtime.sessions[1];
    expect(fresh?.turns[0]?.messages.map((m) => JSON.parse(m.text).input?.kind ?? 'card')).toEqual([
      'card',
      'recovery',
    ]);
    expect(h.cli.sent.map((m) => m.text)).toEqual(['again']);
  });

  test('a permanent error fails the ticket and tells the person', async () => {
    const h = await start({
      playbooks: [echoPlaybook],
      scripts: [[[{ error: 'invalid API key', transient: false }]]],
    });
    await h.say('!echo hi');
    expect(h.store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'failed' });
    expect(h.cli.sent.map((m) => m.text)).toEqual([
      'I stopped working on this: the agent failed and could not recover. A person needs to look at it.',
    ]);
    expect(h.runtime.session('worker:id-1')?.closed).toBe(true);
  });
});

describe('ack', () => {
  test('a worker acknowledges the request first; the person sees the ack, then the result', async () => {
    const playbook = {
      ...echoPlaybook,
      communication: { ...echoPlaybook.communication, ack: 'worker' as const },
    };
    const h = await start({
      playbooks: [playbook],
      scripts: [
        [
          (view) => [
            { tool: 'ack', args: { triggerId: card(view).trigger.id, text: 'Echoing "hi" now.' } },
            ...echoTurn(view),
          ],
        ],
      ],
    });
    await h.say('!echo hi');
    expect(h.cli.sent.map((m) => m.text)).toEqual(['Echoing "hi" now.', 'hi']);
    expect(h.runtime.session('worker:id-1')?.turns[0]?.calls[0]?.result).toMatchObject({
      text: 'Acknowledged. The message is posted.',
    });
  });
});

describe('handback', () => {
  test('a new request on a busy thread is handed back and starts its own ticket', async () => {
    const handBack: Turn = (view) => [
      {
        tool: 'handback',
        args: { triggerId: input(view).trigger, reason: 'A new echo request, not this one' },
      },
    ];
    const h = await start({
      playbooks: [echoPlaybook],
      scripts: [[echoTurn, handBack], [echoTurn]],
    });
    await h.say('!echo hi');
    await h.say('!echo other'); // same thread: owned by the first ticket

    expect(h.cli.sent.map((m) => m.text)).toEqual(['hi', 'other']);
    const tickets = h.store.snapshot().tickets;
    expect(tickets.map((t) => [t.origin, t.stage])).toEqual([
      ['cli:line-1', 'echoed'],
      ['cli:line-2', 'echoed'],
    ]);
    expect(activityOf(tickets[0] as Ticket)).toBe('needs_person/review');
    expect(await h.framework.disposition('cli:line-2')).toMatchObject({
      deliveredTo: [tickets[0]?.id],
      handedBackBy: [tickets[0]?.id],
      decision: { kind: 'accept', ticket: tickets[1]?.id },
    });
    const call = h.runtime.sessions[0]?.turns[1]?.calls[0];
    expect(call?.result).toMatchObject({
      text: `Handed back. It started ticket ${tickets[1]?.id} (playbook echo).`,
    });
  });
});
