// M0 acceptance: scripted scenarios run end to end (CLI Source → engine → fake runtime → CLI)
// with no tokens.
import { activityOf, type Ticket } from '@fyllo-agent/core';
import { afterEach, describe, expect, test } from 'vitest';
import type { Step, Turn, TurnView } from '../src/fake-runtime.js';
import { createHarness, type Harness } from '../src/harness.js';
import { echoPlaybook } from '../src/playbooks/echo.js';

let h: Harness | undefined;
afterEach(async () => {
  expect(h?.runtime.scriptErrors() ?? []).toEqual([]);
  await h?.stop();
  h = undefined;
});

const card = (view: TurnView) => JSON.parse(view.messages[0]?.text ?? '{}');
const input = (view: TurnView) => JSON.parse(view.messages[0]?.text ?? '{}').input;

/** First turn of the echo worker: post the text after "!echo" back. */
function echoTurn(view: TurnView): Step[] {
  const text = String(card(view).trigger.text).replace(/^!echo\s*/, '');
  return [
    {
      tool: 'report',
      args: {
        state: 'ready',
        stage: 'echoed',
        summary: 'Echoed the text',
        evidence: [{ name: 'echo_text', kind: 'text', value: text }],
        message: text,
      },
    },
    { text: 'Echoed; waiting for a reply.' },
  ];
}

/** Second turn: the person replied, so finish. */
function finishTurn(view: TurnView): Step[] {
  return [
    {
      tool: 'report',
      args: { state: 'progress', stage: 'done', summary: `Person replied: ${input(view).text}` },
    },
  ];
}

/** A worker that echoes the text after "!echo" and finishes when the person replies. */
const echoWorker: Turn[] = [echoTurn, finishTurn];

const ticketOn = (harness: Harness, thread: string) =>
  harness.store
    .snapshot()
    .tickets.find((t) => t.threads.some((s) => s.thread === thread)) as Ticket;

describe('M0 walking skeleton', () => {
  test('!echo → ticket → worker reports → reply on the CLI → follow-up → done', async () => {
    h = await createHarness({
      playbooks: [echoPlaybook],
      scripts: [
        [
          // Turn 1: the assignment card. First a report the engine must refuse, then the right one.
          (view) => [
            { tool: 'report', args: { state: 'ready', stage: 'done', summary: 'skipping ahead' } },
            ...echoTurn(view),
          ],
          finishTurn,
        ],
      ],
    });

    // 1. The person asks.
    expect(await h.say('!echo hello world')).toBe('accepted');

    // Trigger → Thread → Gate → Match → Ticket.
    let snap = h.store.snapshot();
    expect(snap.decisions).toMatchObject([
      { kind: 'accept', playbook: 'echo', triggers: ['cli:line-1'] },
    ]);
    expect(snap.threads).toMatchObject([
      {
        id: 'cli:main',
        triggers: ['cli:line-1'],
        subscriptions: [{ ticket: 'id-1', kind: 'owner' }],
      },
    ]);
    let ticket = snap.tickets[0] as Ticket;
    expect(ticket).toMatchObject({
      id: 'id-1',
      title: '!echo hello world',
      status: 'open',
      stage: 'echoed',
      mandate: { playbook: 'echo', strength: 'explicit', matchedBy: 'playbook' },
    });

    // Assignment: one worker session, launched with the assignment card.
    const session = h.runtime.session('worker:id-1');
    expect(session?.turns).toHaveLength(1);
    expect(JSON.parse(session?.turns[0]?.messages[0]?.text ?? '')).toMatchObject({
      ticket: { id: 'id-1', playbook: 'echo', stage: 'received' },
      trigger: { id: 'cli:line-1', text: '!echo hello world' },
    });

    // Report: the skip was refused with the allowed stages; the valid one was accepted.
    const calls = session?.turns[0]?.calls ?? [];
    expect(calls.map((c) => (c.result as { text: string }).text)).toEqual([
      "Report refused: cannot move from stage 'received' to 'done'. Allowed next stages: echoed, gave_up.",
      'Report accepted. Stage: echoed. Ticket: open.',
    ]);
    expect(ticket.reports).toHaveLength(1);
    expect(ticket.evidence).toMatchObject([{ name: 'echo_text', value: 'hello world' }]);
    expect(ticket.lastTurnText).toBe('Echoed; waiting for a reply.');
    expect(activityOf(ticket)).toBe('needs_person/review');

    // The reply reached the person, on the conversation that started the ticket.
    expect(h.cli.sent).toMatchObject([
      { to: { source: 'cli', target: 'main' }, text: 'hello world' },
    ]);

    // 2. The person replies on the same thread: it belongs to the ticket, no new decision.
    await h.say('thanks!');
    snap = h.store.snapshot();
    expect(snap.decisions).toHaveLength(1);
    const disposed = h.events.filter((e) => e.type === 'trigger.disposed');
    expect(disposed.at(-1)).toMatchObject({
      trigger: 'cli:line-2',
      disposition: { deliveredTo: ['id-1'], ownedBy: 'id-1' },
    });
    expect(session?.turns[1]?.messages.map((m) => JSON.parse(m.text).input.text)).toEqual([
      'thanks!',
    ]);

    // 3. The worker finishes: terminal stage → ticket ended, session closed, queue empty.
    ticket = snap.tickets[0] as Ticket;
    expect(ticket).toMatchObject({ status: 'ended', outcome: 'done', stage: 'done' });
    expect(ticket.assignments).toMatchObject([
      { status: 'ended', endReason: 'ticket_ended', inTurn: false },
    ]);
    expect(ticket.inputs).toMatchObject([{ text: 'thanks!', consumed: true }]);
    expect(session?.closed).toBe(true);
    expect(snap.effects).toEqual([]);
    expect(h.runtime.unscripted()).toEqual([]);

    expect(h.events.map((e) => e.type)).toEqual([
      'ticket.created',
      'trigger.disposed',
      'ticket.stage', // received → echoed
      'trigger.disposed',
      'ticket.stage', // echoed → done
      'ticket.ended',
    ]);
  });

  test('two tickets on two threads run side by side; follow-ups reach only their own ticket', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], scripts: [echoWorker, echoWorker] });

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

  test('a dropped report ends the ticket without a message', async () => {
    h = await createHarness({
      playbooks: [echoPlaybook],
      scripts: [
        [
          [
            {
              tool: 'report',
              args: { state: 'dropped', stage: 'gave_up', summary: 'Nothing to echo' },
            },
          ],
        ],
      ],
    });
    await h.say('!echo');
    expect(h.store.snapshot().tickets[0]).toMatchObject({ status: 'ended', outcome: 'dropped' });
    expect(h.cli.sent).toEqual([]);
    expect(h.runtime.session('worker:id-1')?.closed).toBe(true);
  });

  test("inferred work in observe mode is recorded as would_accept; nobody's worker starts", async () => {
    h = await createHarness({ playbooks: [{ ...echoPlaybook, mode: 'observe' }] });
    await h.say('!echo quietly', { addressed: null });
    expect(h.store.snapshot().decisions).toMatchObject([
      { kind: 'would_accept', playbook: 'echo' },
    ]);
    expect(h.store.snapshot().tickets).toEqual([]);
    expect(h.runtime.sessions).toEqual([]);
  });

  test('a person without authority is ignored at the gate', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], allow: { humans: ['someone-else'] } });
    await h.say('!echo hi');
    expect(h.store.snapshot().decisions).toMatchObject([
      { kind: 'ignore', reason: "gate: human 'me' is not on the allowlist" },
    ]);
    expect(h.runtime.sessions).toEqual([]);
  });

  test('a person typing a line on the input stream reaches the agent and sees the reply', async () => {
    const { PassThrough } = await import('node:stream');
    const { cliSource } = await import('../src/cli-source.js');
    const { fakeRuntime } = await import('../src/fake-runtime.js');
    const { memoryStore } = await import('../src/memory-store.js');
    const { allowlistGate, createFramework } = await import('@fyllo-agent/core');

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
    h = await createHarness({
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
    h = await createHarness({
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

describe('prompt assembly', () => {
  test('the stage section follows the ticket from one model request to the next', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], scripts: [echoWorker] });
    await h.say('!echo hi');
    const turn = h.runtime.session('worker:id-1')?.turns[0];
    const stages = turn?.contexts.map((sections) => sections[0]?.text.split('\n')[0]);
    // Before the report, then after it (the report moved the ticket to `echoed`).
    expect(stages).toEqual(['# Current stage: received', '# Current stage: echoed']);
    expect(h.runtime.session('worker:id-1')?.spec.system.map((s) => s.name)).toEqual([
      'base',
      'playbook',
    ]);
  });
});

describe('read', () => {
  test('a worker reads its thread and the whole text of a long message', async () => {
    const long = `!echo ${'word '.repeat(600)}`;
    let page: { items?: { id: string; read?: string }[] } = {};
    let whole = '';
    h = await createHarness({
      playbooks: [echoPlaybook],
      scripts: [
        [
          async (view) => {
            const c = card(view);
            const tool = view.spec.tools.find((t) => t.name === 'read');
            if (!tool) throw new Error('no read tool');
            page = (await tool.invoke({ resource: c.threads[0].read })).data as typeof page;
            whole = String(
              ((await tool.invoke({ resource: c.trigger.read })).data as { text: string }).text,
            );
            return [
              { tool: 'report', args: { state: 'dropped', stage: 'gave_up', summary: 'Too long' } },
            ];
          },
        ],
      ],
    });
    await h.say(long);
    expect(page.items?.map((i) => i.id)).toEqual(['cli:line-1']);
    expect(page.items?.[0]?.read).toBe('trigger/cli:line-1');
    expect(whole.endsWith(long)).toBe(true);
  });
});

describe('ack', () => {
  test('a worker acknowledges the request first; the person sees the ack, then the result', async () => {
    const playbook = {
      ...echoPlaybook,
      communication: { ...echoPlaybook.communication, ack: 'worker' as const },
    };
    h = await createHarness({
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
    h = await createHarness({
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
