// Shared setup for end-to-end tests: the real loop with a scripted model (runLoop), and a
// framework that restarts on the same store with the fake runtime (restartable).
import {
  allowlistGate,
  createFramework,
  type FrameworkOptions,
  loopRuntime,
  type ModelMessage,
  type Playbook,
  type RuntimeEvent,
  type Source,
  type Ticket,
} from '@fyllo-agent/core';
import { type CliSource, cliSource } from '../../src/cli-source.js';
import type { FakeRuntime } from '../../src/fake-runtime.js';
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

export interface RunLoopOptions {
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
