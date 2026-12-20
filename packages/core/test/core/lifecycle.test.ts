import { assert, describe, expect, test, vi } from 'vitest';
import { activityOf } from '../../src/core/activity.js';
import { allowlistGate } from '../../src/gates/allowlist.js';
import {
  at,
  ci,
  depbot,
  echoPlaybook,
  emptyState,
  mallory,
  receiveCmd,
  report,
  run,
  started,
  TICKET,
  testEnv,
  ticketOf,
} from '../helpers/fixtures.js';

const idle = { type: 'TurnEnded', ticket: TICKET, consumeDelivered: true } as const;
const close = receiveCmd('close');
const follow = receiveCmd('still broken');
const playbook = echoPlaybook({ endOn: (t) => (t.text === 'close' ? 'closed' : null) });

function ended() {
  const { state, env } = started({ playbook });
  return { ...run(state, [idle, close], env), env };
}

describe('endOn', () => {
  test('owned once even on two Threads, without waking an idle recovery', () => {
    const { last } = run(emptyState([playbook]), [
      receiveCmd('!echo hi', { links: ['chat:other'] }),
      { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
      { type: 'ThreadFollowed', ticket: TICKET, thread: 'chat:other' },
      idle,
      { type: 'Recover', ticket: TICKET },
      receiveCmd('close', { threads: ['chat:other', 'chat:general'] }),
    ]);
    expect(last.effects.map((e) => e.kind)).toEqual(['close_session']);
    expect(last.events.map((e) => e.type)).toEqual(['ticket.ended', 'trigger.disposed']);
    expect(last.changes.dispositions[0]).toMatchObject({ ownedBy: TICKET, deliveredTo: [TICKET] });
    expect(last.changes.tickets[0]).toMatchObject({
      outcome: 'closed',
      inputs: [{ text: 'close' }],
    });
  });

  test('another human close event goes through Gate, not Resume', () => {
    const { state, env } = ended();
    const { last } = run(state, [receiveCmd('close')], env);
    expect(last.changes.tickets).toEqual([]);
    expect(last.changes.dispositions[0]?.admission?.strength).toBe('explicit');
  });

  test('a system event ends the Ticket and still goes through Gate', () => {
    const { state, env } = started({ playbook });
    const { last } = run(state, [receiveCmd('close', { actor: ci })], env);
    expect(last.effects).toEqual([]);
    expect(last.changes.dispositions[0]).toMatchObject({
      deliveredTo: [TICKET],
      admission: { strength: 'inferred' },
    });
    expect(last.changes.tickets[0]?.status).toBe('ended');
  });
});

describe('Resume', () => {
  test('only the follow-up goes on the new card, later Inputs steer and earlier history stays put', () => {
    const env = testEnv();
    const { state, last } = run(
      emptyState([playbook]),
      [receiveCmd('!echo hi'), receiveCmd('earlier'), close, follow],
      env,
    );
    const ticket = ticketOf(state);
    const assignment = ticket.assignments.at(-1);
    assert(assignment);
    expect(last.events.map((e) => e.type)).toEqual(['ticket.resumed', 'trigger.disposed']);
    expect(last.effects.map((e) => e.kind)).toEqual(['launch']);
    expect(assignment.resumeInput).toBe(ticket.inputs[2]?.id);
    const next = run(
      state,
      [
        receiveCmd('later'),
        { type: 'AssignmentStarted', ticket: TICKET, assignment: assignment.id },
      ],
      env,
    );
    expect(next.last.effects).toMatchObject([
      { kind: 'deliver_input', payload: { input: ticketOf(next.state).inputs[3]?.id } },
    ]);
    expect(ticketOf(next.state).inputs.map((i) => i.assignment)).toEqual([
      undefined,
      undefined,
      assignment.id,
      assignment.id,
    ]);
  });

  test('the old turn cannot report on the new Assignment or close it', () => {
    const { state, env } = started({ playbook });
    const resumed = run(state, [report({ stage: 'gave_up' }), follow], env);
    expect(ticketOf(resumed.state).stage).toBe(playbook.initialStage);
    expect(resumed.last.effects.map((e) => e.kind)).toEqual(['close_session', 'launch']);
    const late = run(resumed.state, [report({ state: 'dropped' })], env);
    expect(late.last.reply).toMatchObject({ ok: false });
    const finished = run(late.state, [idle], env);
    expect(finished.last.effects).toEqual([]);
    expect(ticketOf(finished.state).assignments.map((a) => [a.status, a.inTurn])).toEqual([
      ['ended', false],
      ['pending', false],
    ]);
  });

  test('the expired, stopped, and non-human cases do not resume', () => {
    const { state, env } = ended();
    for (const actor of [ci, depbot]) {
      expect(run(state, [receiveCmd('still broken', { actor })], env).last.changes.tickets).toEqual(
        [],
      );
    }
    const window = 14 * 86400000;
    expect(run(state, [follow], testEnv(at(window - 1), 100)).last.events[0]?.type).toBe(
      'ticket.resumed',
    );
    expect(run(state, [follow], testEnv(at(window), 100)).last.changes.tickets).toEqual([]);
    ticketOf(state).outcome = 'stopped';
    expect(run(state, [follow], env).last.changes.tickets).toEqual([]);
  });

  test('the follow-up passes Gate once, even if denied or routed after a failed recheck', () => {
    const { state, env } = ended();
    const admit = vi.fn(state.config.gate.admit);
    const config = { ...state.config, gate: { admit } };
    const denied = run({ ...state, config }, [receiveCmd('!echo more', { actor: mallory })], env);
    expect(denied.last.changes.tickets).toEqual([]);
    expect(denied.last.changes.dispositions[0]).toMatchObject({
      admission: { strength: 'none' },
      decision: { kind: 'ignore' },
    });
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: mallory }), {
      threadHasLiveTicket: false,
    });
    admit.mockClear();
    const routed = run({ ...state, config: { ...config, playbooks: new Map() } }, [follow], env);
    expect(routed.last.changes.dispositions[0]?.admission?.strength).toBe('explicit');
    expect(admit).toHaveBeenCalledTimes(1);
  });

  test('Gate sees live context subscribers before any Resume', () => {
    const { state, env } = ended();
    const other = run(
      state,
      [receiveCmd('!echo other', { threads: ['chat:other'], links: ['chat:general'] })],
      env,
    );
    const id = other.last.changes.tickets[0]?.id;
    assert(id);
    const admit = vi.fn(state.config.gate.admit);
    const next = run(
      { ...other.state, config: { ...state.config, gate: { admit } } },
      [
        { type: 'ThreadFollowed', ticket: id, thread: 'chat:general' },
        receiveCmd('no', { actor: mallory }),
      ],
      env,
    );
    expect(admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: mallory }), {
      threadHasLiveTicket: true,
    });
    expect(next.last.changes.dispositions[0]?.deliveredTo).toEqual([id]);
    expect(ticketOf(next.state).status).toBe('ended');
  });

  test('a different admitted human resumes without upgrading an inferred Mandate', () => {
    const env = testEnv();
    const { state } = run(
      emptyState([playbook]),
      [receiveCmd('!echo hi', { addressed: null }), close],
      env,
    );
    const gate = allowlistGate({ chat: { humans: ['alice', mallory.id] } });
    const next = run(
      { ...state, config: { ...state.config, gate } },
      [receiveCmd('more', { actor: mallory })],
      env,
    );
    expect(next.last.changes.dispositions[0]).toMatchObject({
      ownedBy: TICKET,
      admission: { strength: 'explicit' },
    });
    expect(ticketOf(next.state).mandate).toEqual(ticketOf(state).mandate);
    expect(ticketOf(next.state).mandate.strength).toBe('inferred');
  });

  test('a tightened Gate or changed match revokes the original grant', () => {
    const { state, env } = ended();
    const denied = {
      ...state,
      config: {
        ...state.config,
        gate: { admit: () => ({ strength: 'inferred' as const, reason: 'downgraded' }) },
      },
    };
    expect(run(denied, [follow], env).last.changes.tickets).toEqual([]);
    for (const config of [
      emptyState([]).config,
      emptyState([echoPlaybook({ match: () => 'no' })]).config,
    ]) {
      expect(run({ ...state, config }, [follow], env).last.changes.tickets).toEqual([]);
    }
  });

  test('a fresh Assignment cannot buy more turns', () => {
    const { state, env } = started({ playbook: { ...playbook, limits: { maxTurns: 1 } } });
    const next = run(state, [{ type: 'TurnStarted', ticket: TICKET }, close, idle, follow], env);
    expect(activityOf(ticketOf(next.state))).toBe('needs_person/blocked');
    expect(next.last.effects).toEqual([]);
  });
});
