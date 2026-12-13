// M1 "done when", in process: kill the engine mid-turn; on restart the ticket recovers with a
// recovery note and nothing is sent twice. The real-process version (SIGKILL on SQLite) is in
// @fyllo-agent/store-sqlite. Crashes are simulated with harness.crash(): the engine's store
// handle and runtime die where they are, and nothing is stopped or released.
import type { OutboundMessage, SendResult, Ticket } from '@fyllo-agent/core';
import { afterEach, describe, expect, test } from 'vitest';
import type { Step, TurnView } from '../src/fake-runtime.js';
import { createHarness, type Harness } from '../src/harness.js';
import { echoPlaybook } from '../src/playbooks/echo.js';

let h: Harness | undefined;
afterEach(async () => {
  expect(h?.runtime.scriptErrors() ?? []).toEqual([]);
  await h?.stop();
  h = undefined;
});

const forever = new Promise<never>(() => {});
const ticket = () => h?.store.snapshot().tickets[0] as Ticket;
const parse = (view: TurnView) =>
  view.messages.map((m) => {
    const json = JSON.parse(m.text);
    return json.input ? { kind: json.input.kind, text: json.input.text } : { kind: 'card' };
  });

/** Reports "ready" with the echoed text, then stays in the turn: the crash happens here. */
const echoThenHang: Step[] = [
  {
    tool: 'report',
    args: {
      state: 'ready',
      stage: 'echoed',
      summary: 'Echoed hello',
      message: 'hello',
      evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
    },
  },
  { until: forever },
];

describe('crash and recovery (in process)', () => {
  test('killed mid-turn: recovers with a note; a repeated message is not sent again', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    await h.cli.say('!echo hello');
    await expect.poll(() => ticket()?.messages[0]?.status).toBe('sent');

    h.crash();

    let seen: { kind: string; text?: string }[] = [];
    const replies: string[] = [];
    await h.restart({
      scripts: [
        [
          (view) => {
            seen = parse(view);
            // A model that repeats itself after the restart, then finishes.
            return [
              echoThenHang[0] as Step,
              { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } },
            ];
          },
        ],
      ],
    });
    for (const call of h.runtime.sessions[0]?.turns[0]?.calls ?? []) {
      replies.push((call.result as { text: string }).text);
    }

    expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']); // sent once
    expect(seen.map((m) => m.kind)).toEqual(['card', 'recovery']);
    expect(seen[1]?.text).toContain('The host restarted during your turn.');
    expect(seen[1]?.text).toContain(
      'Your last report: state ready, stage echoed. Summary: Echoed hello',
    );
    expect(seen[1]?.text).toContain('- to cli:main: "hello"');
    expect(replies[0]).toContain('Your message was not posted again');
    expect(ticket()).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(ticket().assignments.map((a) => a.endReason)).toEqual(['host_restart', 'ticket_ended']);
    expect(h.store.snapshot().effects).toEqual([]);
  });

  test('killed after the Source accepted a message but before it was recorded', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    const harness = h;
    const original = harness.cli.send.bind(harness.cli);
    const calls: string[] = [];
    harness.cli.send = async (m: OutboundMessage): Promise<SendResult> => {
      calls.push(m.id);
      const result = await original(m);
      if (calls.length === 1) harness.crash(); // the process dies right after the send
      return result;
    };
    await harness.cli.say('!echo hello');
    await expect.poll(() => calls.length).toBe(1);
    expect(ticket().messages[0]?.status).toBe('queued'); // never recorded as sent

    await harness.restart({
      scripts: [
        [[{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } }]],
      ],
    });

    // The framework called send again with the same id; the Source is idempotent on it.
    expect(calls).toEqual([calls[0], calls[0]]);
    expect(harness.cli.sent.map((m) => m.text)).toEqual(['hello']);
    expect(ticket().messages).toMatchObject([{ status: 'sent' }]);
    expect(ticket()).toMatchObject({ status: 'ended', outcome: 'done' });
  });

  test('a message the person sent during the lost turn is delivered after the note', async () => {
    h = await createHarness({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    await h.cli.say('!echo hello');
    await expect.poll(() => ticket()?.messages[0]?.status).toBe('sent');
    await h.cli.say('wait, one more thing');
    await expect.poll(() => ticket()?.inputs.length).toBe(1);

    h.crash();
    let seen: { kind: string; text?: string }[] = [];
    await h.restart({
      scripts: [
        [
          (view) => {
            seen = parse(view);
            return [
              { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } },
            ];
          },
        ],
      ],
    });
    expect(seen.map((m) => m.kind)).toEqual(['card', 'recovery', 'trigger']);
    expect(seen[1]?.text).toContain('1 message(s) you had not read yet follow this note.');
    expect(seen[2]?.text).toBe('wait, one more thing');
  });

  test('killed while idle: nothing runs after the restart until the person writes', async () => {
    h = await createHarness({
      playbooks: [echoPlaybook],
      scripts: [[[echoThenHang[0] as Step]]],
    });
    await h.say('!echo hello');
    h.crash();
    await h.restart({
      scripts: [
        [[{ tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } }]],
      ],
    });
    expect(h.runtime.sessions).toEqual([]);
    await h.say('thanks');
    expect(ticket()).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
  });
});
