import { describe, expect, test } from 'vitest';
import type { Ticket } from '../../src/domain/ticket.js';
import {
  assignmentCard,
  inputMessage,
  PREVIEW_CHARS,
  WORKER_BASE,
  workerContext,
  workerSystem,
} from '../../src/shell/prompt.js';
import { renderSections } from '../../src/spi/runtime.js';
import { echoPlaybook, emptyState, receiveCmd, run, trigger } from '../helpers/fixtures.js';

const playbook = echoPlaybook();
const ticketAfter = (...texts: string[]): Ticket => {
  const { state } = run(emptyState([playbook]), [
    receiveCmd('!echo hi'),
    ...texts.map((t) => ({
      type: 'WorkerReported' as const,
      ticket: 'id-1',
      report: JSON.parse(t),
    })),
  ]);
  return state.tickets.get('id-1') as Ticket;
};

describe('worker system sections', () => {
  test('kit text stays inside Instructions, in order', () => {
    const kits = [
      { instructions: '  first ' },
      {},
      { instructions: '  ' },
      { instructions: 'second' },
    ];
    expect(workerSystem({ ...playbook, kits })[1]?.text).toContain(
      `${playbook.instructions}\n\nfirst\n\nsecond\n\n## Stages`,
    );
  });
  test('base, team, playbook: stablest first', () => {
    const sections = workerSystem(playbook, { team: '# Team\nWrite in plain English.' });
    expect(sections.map((s) => s.name)).toEqual(['base', 'team', 'playbook']);
    expect(sections[0]?.text).toBe(WORKER_BASE);
    expect(sections[2]?.text).toContain('# Playbook: echo (version 1)');
    expect(sections[2]?.text).toContain('Echo the text after !echo.');
    expect(sections[2]?.text).toContain(
      '- echoed: Echo posted; next: done; requires evidence: echo_text',
    );
    expect(sections[2]?.text).toContain('At most 20 words per message.');
  });

  test('no team section without team text; the ack policy is spelled out', () => {
    expect(workerSystem(playbook).map((s) => s.name)).toEqual(['base', 'playbook']);
    const worker = workerSystem(
      echoPlaybook({ communication: { ack: 'worker', progress: 'none', maxWords: 20 } }),
    );
    expect(worker[1]?.text).toContain('acknowledge the request with `ack`');
  });

  test('the base section names every protocol tool', () => {
    for (const tool of ['report', 'ack', 'handback', 'read', 'follow_thread', 'unfollow_thread'])
      expect(WORKER_BASE).toContain(`\`${tool}\``);
  });
});

describe('worker context (volatile sections)', () => {
  test('current stage, allowed next stages with missing evidence, and the mandate', () => {
    const sections = workerContext(playbook, ticketAfter());
    expect(sections.map((s) => s.name)).toEqual(['stage', 'policy']);
    const stage = sections[0]?.text ?? '';
    expect(stage).toContain('# Current stage: received');
    expect(stage).toContain(
      '- echoed: Echo posted; requires evidence: echo_text (missing: echo_text)',
    );
    expect(stage).toContain('- gave_up: Could not echo; ends the Ticket (dropped)');
    expect(stage).toContain('Evidence attached: none.');
    expect(sections[1]?.text).toContain('Mandate: Alice asked for this work (explicit).');
  });

  test('follows the ticket: a new stage and attached evidence show on the next request', () => {
    const ticket = ticketAfter(
      JSON.stringify({
        state: 'ready',
        stage: 'echoed',
        summary: 'echoed',
        evidence: [{ name: 'echo_text', kind: 'text', value: 'hi' }],
      }),
    );
    const stage = workerContext(playbook, ticket)[0]?.text ?? '';
    expect(stage).toContain('# Current stage: echoed');
    expect(stage).toContain('- done: Finished; ends the Ticket (done)');
    expect(stage).toContain('Evidence attached: echo_text.');
  });

  test('an ended ticket says so', () => {
    const ticket = ticketAfter(
      JSON.stringify({ state: 'dropped', stage: 'gave_up', summary: 'nothing to echo' }),
    );
    expect(workerContext(playbook, ticket)).toEqual([
      {
        name: 'stage',
        text: '# Ticket ended (dropped)\nThe Ticket is over. Do not report or post again.',
      },
    ]);
  });
});

describe('cards and Inputs', () => {
  test('long text is cut with a read pointer; evidence and threads always have one', () => {
    const long = `!echo ${'x'.repeat(PREVIEW_CHARS)}`;
    const ticket = {
      ...ticketAfter(),
      evidence: [{ name: 'log', kind: 'log' as const, value: 'y'.repeat(500), at: new Date() }],
    };
    const linked = trigger({ id: 'chat:long', text: long, links: ['chat:context'] });
    const card = JSON.parse(assignmentCard(ticket, linked));
    expect(card.trigger.links).toEqual(linked.links);
    expect(card.ticket.read).toBe('ticket/id-1');
    expect(card.trigger.read).toBe('trigger/chat:long');
    expect(card.trigger.text).toMatch(/… \(2006 chars\)$/);
    expect(card.threads).toEqual([{ thread: 'chat:general', read: 'thread/chat:general' }]);
    expect(card.evidence[0]).toMatchObject({ name: 'log', read: 'ticket/id-1/evidence/log' });

    const short = JSON.parse(assignmentCard(ticket, trigger({ text: '!echo hi' })));
    expect(short.trigger.read).toBeUndefined();

    const input = {
      id: 'in-1',
      kind: 'trigger' as const,
      trigger: 'chat:long' as const,
      text: long,
      at: new Date(),
      consumed: false,
    };
    expect(JSON.parse(inputMessage(input, undefined)).input.read).toBe('trigger/chat:long');
    expect(JSON.parse(inputMessage(input, linked)).input.links).toEqual(linked.links);
  });

  test('renderSections joins sections with blank lines', () => {
    expect(
      renderSections([
        { name: 'a', text: '# A\n' },
        { name: 'b', text: '# B' },
      ]),
    ).toBe('# A\n\n# B');
  });
});
