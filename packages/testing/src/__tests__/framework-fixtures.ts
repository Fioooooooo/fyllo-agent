// Shared setup for tests of the createFramework shell: the memory store, a stub runtime that
// records calls and plays no turns, a recording Source, a manual clock and counter ids.
import {
  type AgentRuntime,
  allowlistGate,
  createFramework,
  type DomainEvent,
  type FrameworkOptions,
  type OutboundMessage,
  type Playbook,
  type RuntimeEvent,
  type SendResult,
  type SessionSpec,
  type Source,
  type SourceContext,
  type TriggerInput,
} from '@fyllo-agent/core';
import { memoryStore } from '../memory-store.js';

export const now = new Date('2026-12-01T09:00:00Z');

export function stubRuntime(inputConsumed = false, onOpen?: (spec: SessionSpec) => Promise<void>) {
  const sessions = new Map<string, SessionSpec>();
  const sent: { session: string; id: string; text: string; mode: string }[] = [];
  const closed: string[] = [];
  let handler: ((e: RuntimeEvent) => void) | undefined;
  const runtime: AgentRuntime = {
    capabilities: {
      steer: true,
      resume: false,
      builtinTools: [],
      subagents: false,
      usage: false,
      inputConsumed,
    },
    async openSession(spec) {
      await onOpen?.(spec);
      sessions.set(spec.key, spec);
      return { key: spec.key };
    },
    async send(session, msg, mode) {
      sent.push({ session: session.key, id: msg.id, text: msg.text, mode });
    },
    async interrupt() {},
    async close(session) {
      closed.push(session.key);
    },
    onEvent(h) {
      handler = h;
      return {
        dispose() {
          handler = undefined;
        },
      };
    },
  };
  return { runtime, sessions, sent, closed, emit: (e: RuntimeEvent) => handler?.(e) };
}

/** `result` may throw to simulate a Source that raises an error. */
export function recordingSource(
  result: (m: OutboundMessage) => SendResult | Promise<SendResult> = (m) => ({
    ok: true,
    messageId: m.id,
  }),
) {
  const sent: OutboundMessage[] = [];
  let ctx: SourceContext | undefined;
  const source: Source = {
    id: 'cli',
    kind: 'test',
    async start(c) {
      ctx = c;
    },
    async stop() {},
    async send(m) {
      sent.push(m);
      return result(m);
    },
  };
  let n = 0;
  const say = (text: string, overrides: Partial<TriggerInput> = {}) => {
    n += 1;
    return (ctx as SourceContext).receive({
      id: `cli:${n}`,
      kind: 'message',
      threads: ['cli:main'],
      actor: { id: 'alice', kind: 'human' },
      addressed: 'direct',
      text,
      at: now,
      replyTo: [{ source: 'cli', target: 'main' }],
      ...overrides,
    });
  };
  return { source, sent, say };
}

export const playbook: Playbook = {
  id: 'echo',
  version: 1,
  description: 'Echo',
  match: (t) =>
    t.text.startsWith('!echo') ? 'start' : t.text.includes('maybe') ? 'candidate' : 'no',
  mode: 'auto',
  priority: 'normal',
  instructions: 'Echo the text.',
  initialStage: 'received',
  stages: {
    received: { description: 'Read it', next: ['done'] },
    done: { description: 'Done', next: [], terminal: 'done' },
  },
  communication: {
    ack: 'template',
    ackTemplate: (t) => `On it: ${t.title}`,
    progress: 'none',
    maxWords: 20,
  },
};

export interface SetupOptions {
  sendResult?: (m: OutboundMessage) => SendResult | Promise<SendResult>;
  inputConsumed?: boolean;
  /** Runs before the stub runtime opens a session; await something to hold the launch. */
  onOpen?: (spec: SessionSpec) => Promise<void>;
  effects?: FrameworkOptions['effects'];
}

export function setup(opts: SetupOptions = {}) {
  let time = now.getTime();
  const store = memoryStore();
  const rt = stubRuntime(opts.inputConsumed, opts.onOpen);
  const src = recordingSource(opts.sendResult);
  const events: DomainEvent[] = [];
  let n = 0;
  const framework = createFramework({
    store,
    runtime: rt.runtime,
    sources: [src.source],
    gate: allowlistGate({ cli: { humans: ['alice'] } }),
    playbooks: [playbook],
    observers: [
      { on: (e) => void events.push(e) },
      {
        on: () => {
          throw new Error('observer bug');
        },
      },
    ],
    clock: () => new Date(time),
    newId: () => `id-${++n}`,
    ...(opts.effects ? { effects: opts.effects } : {}),
  });
  /** Moves the manual clock forward. */
  const advance = (ms: number) => {
    time += ms;
  };
  return { store, rt, src, events, framework, advance };
}
