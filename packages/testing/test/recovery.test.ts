// Recovery on start (design 04, "Recovery") after a graceful restart, as in a deploy. Crashes
// mid-turn are in crash.test.ts.
import { activityOf, allowlistGate, createFramework, type Ticket } from '@fyllo-agent/core';
import { expect, test } from 'vitest';
import { cliSource } from '../src/cli-source.js';
import { fakeRuntime, type Turn } from '../src/fake-runtime.js';
import { memoryStore } from '../src/memory-store.js';
import { echoPlaybook } from '../src/playbooks/echo.js';

test('an idle worker gets its recovery note with the next message after a restart', async () => {
  const store = memoryStore();
  const cli = cliSource();
  let ids = 0;
  const engine = (runtime: ReturnType<typeof fakeRuntime>) =>
    createFramework({
      store: store.connect(),
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      playbooks: [echoPlaybook],
      newId: () => `id-${++ids}`,
      lease: { ttlMs: 60 },
    });
  const settle = async (f: ReturnType<typeof engine>, rt: ReturnType<typeof fakeRuntime>) => {
    for (let i = 0; i < 100 && (rt.busy() || i === 0); i++) {
      await f.settle();
      await rt.settle();
    }
    await f.settle();
  };

  // Before the restart: the worker echoes and waits for the person.
  const echo: Turn = (view) => {
    const card = JSON.parse(view.messages[0]?.text ?? '{}');
    const text = String(card.trigger.text).replace(/^!echo\s*/, '');
    return [
      {
        tool: 'report',
        args: {
          state: 'ready',
          stage: 'echoed',
          summary: 'Echoed',
          message: text,
          evidence: [{ name: 'echo_text', kind: 'text', value: text }],
        },
      },
    ];
  };
  const rt1 = fakeRuntime({ scripts: [[echo]] });
  const first = engine(rt1);
  await first.start();
  await cli.say('!echo hello');
  await settle(first, rt1);
  await first.stop();
  expect(cli.sent.map((m) => m.text)).toEqual(['hello']);

  // After the restart: nothing launches until the person writes.
  let seen: string[] = [];
  const rt2 = fakeRuntime({
    scripts: [
      [
        (view) => {
          seen = view.messages.map((m) => m.text);
          return [{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } }];
        },
      ],
    ],
  });
  const second = engine(rt2);
  await second.start();
  await settle(second, rt2);
  expect(rt2.sessions).toEqual([]);
  let ticket = store.snapshot().tickets[0] as Ticket;
  expect(ticket.assignments.map((a) => [a.status, a.endReason, a.waitsForInput])).toEqual([
    ['ended', 'host_restart', undefined],
    ['pending', undefined, true],
  ]);
  expect(activityOf(ticket)).toBe('needs_person/review');

  await cli.say('thanks!');
  await settle(second, rt2);
  // The new session: assignment card, then the recovery note, then the message.
  expect(seen).toHaveLength(3);
  expect(JSON.parse(seen[0] as string).ticket).toMatchObject({ stage: 'echoed' });
  const note = JSON.parse(seen[1] as string).input;
  expect(note.kind).toBe('recovery');
  expect(note.text).toContain('The host restarted while you were waiting.');
  expect(note.text).toContain('- to cli:main: "hello"');
  expect(JSON.parse(seen[2] as string).input.text).toBe('thanks!');
  ticket = store.snapshot().tickets[0] as Ticket;
  expect(ticket).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(cli.sent.map((m) => m.text)).toEqual(['hello']); // nothing sent twice
  await second.stop();
});
