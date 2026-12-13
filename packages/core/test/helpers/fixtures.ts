// Shared builders for core unit tests. Not part of the published package.
import type { Command } from '../../src/core/commands.js';
import { decide } from '../../src/core/decide.js';
import type { Env, State, Transition } from '../../src/core/state.js';
import type { Risk } from '../../src/domain/actions.js';
import type { Actor } from '../../src/domain/common.js';
import type { Playbook } from '../../src/domain/playbook.js';
import type { Trigger } from '../../src/domain/trigger.js';
import { allowlistGate } from '../../src/gates/allowlist.js';
import type { ToolCallEnd, ToolLedger } from '../../src/shell/tools.js';

export const T0 = new Date('2026-12-01T09:00:00Z');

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
    config: { gate, playbooks: new Map(playbooks.map((p) => [p.id, p])) },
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
