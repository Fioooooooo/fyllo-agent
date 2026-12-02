// Shared builders for core unit tests. Not part of the published package.
import type { Actor } from '../domain/common.js';
import type { Playbook } from '../domain/playbook.js';
import type { Trigger } from '../domain/trigger.js';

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
