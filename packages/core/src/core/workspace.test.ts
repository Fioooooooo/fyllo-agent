import { describe, expect, test } from 'vitest';
import { echoPlaybook, emptyState, receiveCmd, run, testEnv } from '../__tests__/fixtures.js';
import type { Ticket } from '../domain/ticket.js';
import { validatePlaybooks } from '../domain/validate-playbook.js';
import type { Command } from './commands.js';
import type { Effect } from './effects.js';
import type { State } from './state.js';
import { RELEASE_MODES } from './workspace.js';

// After `started()`: ticket id-1, assignment id-2, running and in its first turn.
const TICKET = 'id-1';
const withWorkspace = () => echoPlaybook({ workspace: 'git' });

function started() {
  const env = testEnv();
  const { state } = run(
    emptyState([withWorkspace()]),
    [receiveCmd('!echo hi'), { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' }],
    env,
  );
  return { state, env };
}

const ticketOf = (state: State) => state.tickets.get(TICKET) as Ticket;
const kinds = (effects: Effect[]) => effects.map((e) => e.kind);
const releaseOf = (effects: Effect[]) => effects.find((e) => e.kind === 'release_workspace');

describe('accept', () => {
  test('a playbook with a workspace: the ticket records its kind; prepare is queued before launch', () => {
    const { state, last } = run(emptyState([withWorkspace()]), [receiveCmd('!echo hi')]);
    expect(ticketOf(state).workspace).toEqual({ kind: 'git' });
    expect(ticketOf(state).shortName).toBe('echo-echo-hi-id1');
    const session = last.effects.filter((e) => e.orderKey === `${TICKET}:session`);
    expect(session).toEqual([
      {
        kind: 'prepare_workspace',
        key: TICKET,
        orderKey: `${TICKET}:session`,
        payload: { ticket: TICKET },
      },
      expect.objectContaining({ kind: 'launch' }),
    ]);
  });

  test('without a workspace: nothing to prepare, nothing to release', () => {
    const { state, last } = run(emptyState(), [
      receiveCmd('!echo hi'),
      { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
    ]);
    expect(ticketOf(state).workspace).toBeUndefined();
    expect(kinds(last.effects)).not.toContain('prepare_workspace');
    const { last: ended } = run(state, [
      { type: 'RuntimeError', ticket: TICKET, transient: false, message: 'boom' },
    ]);
    expect(kinds(ended.effects)).not.toContain('release_workspace');
  });
});

describe('WorkspacePrepared', () => {
  test('records the id and working directory; a new handle replaces them', () => {
    const { state, env } = started();
    const { state: s1 } = run(
      state,
      [{ type: 'WorkspacePrepared', ticket: TICKET, id: 'w-1', cwd: '/w/1' }],
      env,
    );
    expect(ticketOf(s1).workspace).toEqual({
      kind: 'git',
      id: 'w-1',
      cwd: '/w/1',
      preparedAt: env.now,
    });
    const { state: s2 } = run(s1, [{ type: 'WorkspacePrepared', ticket: TICKET, id: 'w-2' }], env);
    expect(ticketOf(s2).workspace).toEqual({ kind: 'git', id: 'w-2', preparedAt: env.now });
  });

  test('ignored for a ticket without a workspace', () => {
    const { state } = run(emptyState(), [receiveCmd('!echo hi')]);
    const { last } = run(state, [{ type: 'WorkspacePrepared', ticket: TICKET, id: 'w-1' }]);
    expect(last.changes.tickets).toEqual([]);
  });
});

describe('release at the end', () => {
  test('done, dropped and closed destroy; failed and stopped keep the work for a person', () => {
    expect(RELEASE_MODES).toEqual({
      done: 'destroy',
      dropped: 'destroy',
      closed: 'destroy',
      failed: 'keep',
      stopped: 'keep',
    });
  });

  test('done keeps nothing: the release (destroy) is queued on the session key with the close', () => {
    const { state, env } = started();
    const { last } = run(
      state,
      [
        { type: 'TurnEnded', ticket: TICKET, consumeDelivered: true },
        {
          type: 'WorkerReported',
          ticket: TICKET,
          report: { state: 'ready', stage: 'gave_up', summary: 's' },
        },
      ],
      env,
    );
    // The report came between turns: no turn runs, so the session closes now.
    expect(kinds(last.effects)).toEqual(['close_session', 'release_workspace']);
    expect(releaseOf(last.effects)).toEqual({
      kind: 'release_workspace',
      key: TICKET,
      orderKey: `${TICKET}:session`,
      payload: { ticket: TICKET, kind: 'git', mode: 'destroy' },
    });
  });

  test('a failed ticket keeps its workspace', () => {
    const { state, env } = started();
    const { last } = run(
      state,
      [{ type: 'RuntimeError', ticket: TICKET, transient: false, message: 'boom' }],
      env,
    );
    expect(releaseOf(last.effects)?.payload).toEqual({ ticket: TICKET, kind: 'git', mode: 'keep' });
  });

  test('ended during a turn: queued at the end, and queued again when the turn ends', () => {
    const { state, env } = started();
    const report: Command = {
      type: 'WorkerReported',
      ticket: TICKET,
      report: { state: 'dropped', summary: 'not mine' },
    };
    const { state: s1, last: atEnd } = run(state, [report], env);
    expect(kinds(atEnd.effects)).toEqual(['release_workspace']);
    const { state: s2, last: atTurnEnd } = run(
      s1,
      [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: true }],
      env,
    );
    expect(kinds(atTurnEnd.effects)).toEqual(['close_session', 'release_workspace']);
    expect(releaseOf(atTurnEnd.effects)?.payload.mode).toBe('destroy');

    const { state: s3 } = run(
      s2,
      [{ type: 'WorkspaceReleased', ticket: TICKET, mode: 'destroy' }],
      env,
    );
    expect(ticketOf(s3).workspace?.released).toEqual({ mode: 'destroy', at: env.now });
  });

  test('a released workspace is not released again', () => {
    const { state, env } = started();
    const { state: s1 } = run(
      state,
      [
        { type: 'WorkerReported', ticket: TICKET, report: { state: 'dropped', summary: 'x' } },
        { type: 'WorkspaceReleased', ticket: TICKET, mode: 'destroy' },
      ],
      env,
    );
    const { last } = run(s1, [{ type: 'TurnEnded', ticket: TICKET, consumeDelivered: true }], env);
    expect(kinds(last.effects)).toEqual(['close_session']);
  });
});

describe('playbook checks', () => {
  test('builtinTools needs a workspace, names once each', () => {
    expect(validatePlaybooks([echoPlaybook({ builtinTools: ['shell'] })])).toEqual([
      "playbook 'echo': builtinTools needs a workspace: built-in tools run in the workspace, which makes them safe",
    ]);
    expect(
      validatePlaybooks([echoPlaybook({ workspace: 'git', builtinTools: ['shell', 'shell'] })]),
    ).toEqual(["playbook 'echo': builtinTools: 'shell' is listed twice"]);
    expect(validatePlaybooks([echoPlaybook({ workspace: ' ' })])).toEqual([
      "playbook 'echo': workspace must be the kind of a workspace provider",
    ]);
    expect(
      validatePlaybooks([echoPlaybook({ workspace: 'git', builtinTools: ['shell'] })]),
    ).toEqual([]);
  });
});
