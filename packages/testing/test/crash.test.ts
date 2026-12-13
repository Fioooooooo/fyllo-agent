// M1 "done when", in process: kill the engine mid-turn; on restart the ticket recovers with a
// recovery note and nothing is sent twice. The real-process version (SIGKILL on SQLite) is in
// @fyllo-agent/store-sqlite. Crashes are simulated with harness.crash(): the engine's store
// handle and runtime die where they are, and nothing is stopped or released.
import type { Ticket } from '@fyllo-agent/core';
import type { OutboundMessage, SendResult } from '@fyllo-agent/core/spi';
import { describe, expect, test } from 'vitest';
import type { Step } from '../src/fake-runtime.js';
import type { Harness } from '../src/harness.js';
import { echoPlaybook } from '../src/playbooks/echo.js';
import { done, echoed, inputs, useHarness } from './helpers/run-fixtures.js';

const start = useHarness();
const forever = new Promise<never>(() => {});
const ticket = (h: Harness) => h.store.snapshot().tickets[0] as Ticket;

/** Reports "ready" with the echoed text, then stays in the turn: the crash happens here. */
const echoThenHang: Step[] = [echoed('hello'), { until: forever }];

describe('crash and recovery (in process)', () => {
  test('killed mid-turn: recovers with a note; a repeated message is not sent again', async () => {
    const h = await start({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    await h.cli.say('!echo hello');
    await expect.poll(() => ticket(h)?.messages[0]?.status).toBe('sent');

    h.crash();

    let seen: { kind: string; text?: string }[] = [];
    const replies: string[] = [];
    await h.restart({
      scripts: [
        [
          (view) => {
            seen = inputs(view);
            // A model that repeats itself after the restart, then finishes.
            return [echoed('hello'), done];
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
    expect(ticket(h)).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(ticket(h).assignments.map((a) => a.endReason)).toEqual(['host_restart', 'ticket_ended']);
    expect(h.store.snapshot().effects).toEqual([]);
  });

  test('killed after the Source accepted a message but before it was recorded', async () => {
    const h = await start({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    const original = h.cli.send.bind(h.cli);
    const calls: string[] = [];
    h.cli.send = async (m: OutboundMessage): Promise<SendResult> => {
      calls.push(m.id);
      const result = await original(m);
      if (calls.length === 1) h.crash(); // the process dies right after the send
      return result;
    };
    await h.cli.say('!echo hello');
    await expect.poll(() => calls.length).toBe(1);
    expect(ticket(h).messages[0]?.status).toBe('queued'); // never recorded as sent

    await h.restart({ scripts: [[[done]]] });

    // The framework called send again with the same id; the Source is idempotent on it.
    expect(calls).toEqual([calls[0], calls[0]]);
    expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
    expect(ticket(h).messages).toMatchObject([{ status: 'sent' }]);
    expect(ticket(h)).toMatchObject({ status: 'ended', outcome: 'done' });
  });

  test('a message the person sent during the lost turn is delivered after the note', async () => {
    const h = await start({ playbooks: [echoPlaybook], scripts: [[echoThenHang]] });
    await h.cli.say('!echo hello');
    await expect.poll(() => ticket(h)?.messages[0]?.status).toBe('sent');
    await h.cli.say('wait, one more thing');
    await expect.poll(() => ticket(h)?.inputs.length).toBe(1);

    h.crash();
    let seen: { kind: string; text?: string }[] = [];
    await h.restart({
      scripts: [
        [
          (view) => {
            seen = inputs(view);
            return [done];
          },
        ],
      ],
    });
    expect(seen.map((m) => m.kind)).toEqual(['card', 'recovery', 'trigger']);
    expect(seen[1]?.text).toContain('1 message(s) you had not read yet follow this note.');
    expect(seen[2]?.text).toBe('wait, one more thing');
  });

  // A graceful stop (a deploy) leaves the assignment running, like a crash.
  test.each([
    ['killed', (h: Harness) => h.crash()],
    ['stopped', (h: Harness) => h.stop()],
  ])(
    '%s while idle: nothing runs until the person writes; then the note comes first',
    async (_how, end) => {
      const h = await start({ playbooks: [echoPlaybook], scripts: [[[echoed('hello')]]] });
      await h.say('!echo hello');
      await end(h);
      let seen: { kind: string; text?: string }[] = [];
      await h.restart({
        scripts: [
          [
            (view) => {
              seen = inputs(view);
              return [done];
            },
          ],
        ],
      });
      expect(h.runtime.sessions).toEqual([]);
      await h.say('thanks');
      expect(seen.map((m) => m.kind)).toEqual(['card', 'recovery', 'trigger']);
      expect(seen[1]?.text).toContain('The host restarted while you were waiting.');
      expect(ticket(h)).toMatchObject({ status: 'ended', outcome: 'done' });
      expect(h.cli.sent.map((m) => m.text)).toEqual(['hello']);
    },
  );
});
