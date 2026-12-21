// Shared builders for core unit tests. Not part of the published package.
import type { Command } from '../../src/core/commands.js';
import { decide } from '../../src/core/decide.js';
import type { Env, State, Transition } from '../../src/core/state.js';
import type { ActionPolicy, Risk } from '../../src/domain/actions.js';
import type { Actor, TriggerId } from '../../src/domain/common.js';
import type { Playbook } from '../../src/domain/playbook.js';
import type { ReportInput, Ticket, TicketInfo } from '../../src/domain/ticket.js';
import type { Trigger } from '../../src/domain/trigger.js';
import { allowlistGate } from '../../src/gates/allowlist.js';
import { createRedactor, secretsFor } from '../../src/shell/redact.js';
import {
  bindTool,
  resolveTools,
  type ToolCallEnd,
  type ToolLedger,
} from '../../src/shell/tools.js';
import { silentLogger } from '../../src/spi/logger.js';
import type { ToolDefinition } from '../../src/spi/tools.js';

export const T0 = new Date('2026-12-01T09:00:00Z');

/** `ms` milliseconds after T0. */
export const at = (ms: number) => new Date(T0.getTime() + ms);

export const alice: Actor = { id: 'alice', kind: 'human', name: 'Alice' };
export const mallory: Actor = { id: 'mallory', kind: 'human' };
export const ci: Actor = { id: 'ci', kind: 'system' };
export const depbot: Actor = { id: 'dependabot', kind: 'bot' };

let seq = 0;

/** A chat message Trigger on `chat:general` from alice, addressed to the agent. */
export function trigger(overrides: Partial<Trigger> = {}): Trigger {
  seq += 1;
  const id = overrides.id ?? `chat:msg-${seq}`;
  return {
    id: id as Trigger['id'],
    source: 'chat',
    kind: 'message',
    threads: ['chat:general'],
    actor: alice,
    addressed: 'mention',
    text: 'please echo hello',
    at: T0,
    receivedAt: T0,
    replyTo: [{ source: 'chat', target: 'general' }],
    ...overrides,
  };
}

/** Starts on messages beginning with "!echo"; "maybe echo" is a candidate. */
export function echoPlaybook(overrides: Partial<Playbook> = {}): Playbook {
  return {
    id: 'echo',
    version: 1,
    description: 'Echo a message back',
    match(t) {
      if (t.kind !== 'message') return 'no';
      if (t.text.startsWith('!echo')) return 'start';
      if (t.text.includes('maybe echo')) return 'candidate';
      return 'no';
    },
    mode: 'auto',
    priority: 'normal',
    instructions: 'Echo the text after !echo.',
    initialStage: 'received',
    stages: {
      received: { description: 'Read the request', next: ['echoed', 'gave_up'] },
      echoed: { description: 'Echo posted', next: ['done'], evidence: ['echo_text'] },
      done: { description: 'Finished', next: [], terminal: 'done' },
      gave_up: { description: 'Could not echo', next: [], terminal: 'dropped' },
    },
    communication: { ack: 'none', progress: 'none', maxWords: 20 },
    ...overrides,
  };
}

// ── State helpers ─────────────────────────────────────────────────────────────

export const gate = allowlistGate({
  chat: { humans: ['alice'], bots: ['dependabot'], systems: 'inferred' },
});

/** Ids `id-<start+1>`, `id-<start+2>`, … and a fixed clock. */
export function testEnv(now: Date = T0, start = 0): Env {
  let n = start;
  return {
    now,
    newId: () => {
      n += 1;
      return `id-${n}`;
    },
  };
}

export function emptyState(playbooks: Playbook[] = [echoPlaybook()]): State {
  return {
    config: {
      gate,
      scan: (text) => ({ text, matches: 0 }),
      playbooks: new Map(playbooks.map((p) => [p.id, p])),
    },
    triggers: new Map(),
    threads: new Map(),
    tickets: new Map(),
    dispositions: new Map(),
  };
}

/** Applies a transition's upserts, the way the shell commits them. */
export function apply(state: State, t: Transition): State {
  const triggers = new Map(state.triggers);
  const threads = new Map(state.threads);
  const tickets = new Map(state.tickets);
  for (const x of t.changes.triggers) triggers.set(x.id, x);
  for (const x of t.changes.threads) threads.set(x.id, x);
  for (const x of t.changes.tickets) tickets.set(x.id, x);
  const dispositions = new Map(state.dispositions);
  for (const x of t.changes.dispositions) dispositions.set(x.id, x);
  return { config: state.config, triggers, threads, tickets, dispositions };
}

/** Runs commands in order, applying each transition. Returns the final state and the last transition. */
export function run(state: State, commands: Command[], env: Env = testEnv()) {
  let last: Transition | undefined;
  for (const command of commands) {
    last = decide(state, command, env);
    state = apply(state, last);
  }
  return { state, last: last as Transition };
}

/** A `Receive` command for a chat message (see `trigger`). */
export function receiveCmd(text: string, overrides: Partial<Trigger> = {}): Command {
  const { source, receivedAt: _, ...t } = trigger({ text, ...overrides });
  return { type: 'Receive', source, trigger: t };
}

// ── A running ticket ──────────────────────────────────────────────────────────

/** The ticket `started()` opens. */
export const TICKET = 'id-1';

export const ticketOf = (state: State, id = TICKET) => state.tickets.get(id) as Ticket;

/**
 * Ticket id-1 with assignment id-2 running and in its first turn, from "!echo hi".
 * `env` continues the ids; `origin` sets the first Trigger's id.
 */
export function started(options: { playbook?: Playbook; origin?: string } = {}) {
  const env = testEnv();
  const { playbook = echoPlaybook(), origin } = options;
  const result = run(
    emptyState([playbook]),
    [
      receiveCmd('!echo hi', origin ? { id: origin as TriggerId } : {}),
      { type: 'AssignmentStarted', ticket: TICKET, assignment: 'id-2' },
    ],
    env,
  );
  return { ...result, env };
}

/** A `WorkerReported` command for ticket id-1; state `progress` unless given. */
export const report = (r: Partial<ReportInput>): Command => ({
  type: 'WorkerReported',
  ticket: TICKET,
  report: { state: 'progress', summary: 's', ...r },
});

// ── Tools ─────────────────────────────────────────────────────────────────────

/** The ticket a bound tool sees. */
export const ticketInfo: TicketInfo = {
  id: 't1',
  title: 'Fix it',
  shortName: 'echo-fix-it-t1',
  playbook: 'echo',
  playbookVersion: 1,
  stage: 'received',
  status: 'open',
  data: {},
};

/** Reads and drafts run; reversible and irreversible actions are denied. */
export function defaultActions(): ActionPolicy {
  return { read: 'auto', draft: 'auto', reversible: 'deny', irreversible: 'deny' };
}

/** Prepares one tool and binds it for `ticketInfo`. */
export function bind(
  tool: ToolDefinition,
  actions: ActionPolicy = defaultActions(),
  ledger = recordingLedger().ledger,
  redactor = createRedactor(),
  secrets = secretsFor({}, redactor),
) {
  const playbook = echoPlaybook({ tools: [tool] });
  const prepared = resolveTools({
    tools: [],
    playbooks: [playbook],
    workspaces: [],
  }).get(playbook.id)?.[0];
  if (!prepared) throw new Error('not prepared');
  return bindTool(prepared, {
    ticketId: ticketInfo.id,
    ledger,
    ticket: async () => ticketInfo,
    actions: () => actions,
    log: silentLogger,
    secrets,
    sources: {
      read: async (resource: string) => ({ resource, error: 'not_found' as const, message: '' }),
    },
    redactor,
  });
}

/** A tool call ledger in memory, for binding tests: what `start` and `end` received. */
export function recordingLedger() {
  const calls: { n: number; tool: string; args: unknown; risk?: Risk; ended?: ToolCallEnd }[] = [];
  const ledger: ToolLedger = {
    async start(tool, args, risk) {
      calls.push({ n: calls.length + 1, tool, args, ...(risk ? { risk } : {}) });
      return calls.length;
    },
    async end(n, ended) {
      const call = calls[n - 1];
      if (call) call.ended = ended;
    },
  };
  return { calls, ledger };
}
