// Shared setup for end-to-end tests: the real loop with a scripted model (runLoop), a
// framework that restarts on the same store with the fake runtime (restartable), and the
// harness with the echo worker (useHarness, echoTurn).
import {
  allowlistGate,
  createFramework,
  type FrameworkOptions,
  loopRuntime,
  type Playbook,
  type Ticket,
} from '@fyllo-agent/core';
import type { ModelMessage, RuntimeEvent, Source } from '@fyllo-agent/core/spi';
import { afterEach, expect } from 'vitest';
import { type CliSource, cliSource } from '../../src/cli-source.js';
import type { FakeRuntime, Step, TurnView } from '../../src/fake-runtime.js';
import { createHarness, type Harness, type HarnessOptions } from '../../src/harness.js';
import { memoryStore } from '../../src/memory-store.js';
import { type ModelStep, scriptedModel } from '../../src/scripted-model.js';

export const MODEL = { provider: 'test', id: 'm' };

/** A two-stage playbook started by `!triage`; callers add `tools` and `instructions`. */
export const triage: Playbook = {
  id: 'triage',
  version: 1,
  description: 'Summarize an issue',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!triage') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Read the issue and report a summary.',
  initialStage: 'reading',
  stages: {
    reading: { description: 'Read the issue', next: ['done'] },
    done: { description: 'Summarized', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

/** The tool results in a model request's messages. */
export function toolResults(messages: ModelMessage[] = []) {
  return messages.flatMap((m) =>
    m.role === 'tool' ? [{ tool: m.toolName, text: m.text, isError: m.isError ?? false }] : [],
  );
}

/** A model step that calls `report`. */
export const report = (args: Record<string, unknown>): ModelStep => ({
  toolCalls: [{ name: 'report', args: { summary: 's', ...args } }],
});

interface RunLoopOptions {
  playbook: Playbook;
  /** The line the person types. */
  say: string;
  /** Wraps the CLI Source, e.g. to make it readable. */
  source?: (cli: CliSource) => Source;
  options?: Partial<FrameworkOptions>;
}

/** One person's line through createFramework and the real loop, until the loop is idle. */
export async function runLoop(steps: ModelStep[], opts: RunLoopOptions) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((e) => events.push(e));
  const store = memoryStore();
  const cli = cliSource();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [opts.source?.(cli) ?? cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [opts.playbook],
    ...opts.options,
  });
  await fyllo.start();
  await cli.say(opts.say);
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.settle();
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { model, store, cli, events, ticket };
}

/** A framework on one store and CLI that can stop and start again, as in a deploy. */
export function restartable(
  options: Pick<FrameworkOptions, 'playbooks'> & Partial<FrameworkOptions>,
) {
  const store = memoryStore();
  const cli = cliSource();
  let ids = 0;
  const engine = (runtime: FakeRuntime) =>
    createFramework({
      store: store.connect(),
      runtime,
      sources: [cli],
      gate: allowlistGate({ cli: { humans: ['me'] } }),
      newId: () => `id-${++ids}`,
      lease: { ttlMs: 60 },
      ...options,
    });
  /** Runs the framework and the fake runtime until both are idle. */
  const settle = async (f: ReturnType<typeof engine>, rt: FakeRuntime) => {
    for (let i = 0; i < 100 && (rt.busy() || i === 0); i++) {
      await f.settle();
      await rt.settle();
    }
    await f.settle();
  };
  return { store, cli, engine, settle };
}

/** A promise held open until `resolve` is called. */
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Returns a function that creates a harness; after each test it checks the scripts and stops it. */
export function useHarness() {
  let h: Harness | undefined;
  afterEach(async () => {
    expect(h?.runtime.scriptErrors() ?? []).toEqual([]);
    await h?.stop();
    h = undefined;
  });
  return async (options: HarnessOptions) => {
    h = await createHarness(options);
    return h;
  };
}

/** The assignment card: the first message of a worker's turn. */
export const card = (view: TurnView) => JSON.parse(view.messages[0]?.text ?? '{}');

/** The messages of a worker's turn: the card, or an Input's kind and text. */
export const inputs = (view: TurnView): { kind: string; text?: string }[] =>
  view.messages.map((m) => {
    const json = JSON.parse(m.text);
    return json.input
      ? { kind: json.input.kind, text: json.input.text }
      : { kind: 'card', text: json.recovery };
  });

/** The echo worker's report: post `text` back, then wait for the person. */
export const echoed = (text: string): Step => ({
  tool: 'report',
  args: {
    state: 'ready',
    stage: 'echoed',
    summary: `Echoed ${text}`,
    message: text,
    evidence: [{ name: 'echo_text', kind: 'text', value: text }],
  },
});

/** The echo worker's report when the person replied. */
export const done: Step = {
  tool: 'report',
  args: { state: 'progress', stage: 'done', summary: 'Done' },
};

/** First turn of the echo worker: post the text after "!echo" back. */
export const echoTurn = (view: TurnView): Step[] => [
  echoed(String(card(view).trigger.text).replace(/^!echo\s*/, '')),
];
