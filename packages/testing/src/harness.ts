import {
  type AllowlistEntry,
  allowlistGate,
  createFramework,
  type DomainEvent,
  type Framework,
  type Gate,
  type Playbook,
} from '@fyllo-agent/core';
import { type CliSource, cliSource } from './cli-source.js';
import { type FakeRuntime, type FakeRuntimeOptions, fakeRuntime } from './fake-runtime.js';
import { type MemoryStore, memoryStore } from './memory-store.js';

export interface HarnessOptions {
  playbooks: Playbook[];
  /** Scripted worker turns, in session-open order (see `fakeRuntime`). */
  scripts?: FakeRuntimeOptions['scripts'];
  capabilities?: FakeRuntimeOptions['capabilities'];
  /** Default: the CLI actor `me` is an allowlisted human. */
  gate?: Gate;
  /** Allowlist for the CLI Source, when `gate` is not given. Default `{ humans: ['me'] }`. */
  allow?: AllowlistEntry;
  /** Start time of the manual clock. Default 2026-01-01T00:00:00Z. */
  start?: Date;
}

export interface Harness {
  framework: Framework;
  store: MemoryStore;
  runtime: FakeRuntime;
  cli: CliSource;
  /** Every DomainEvent, in order. */
  events: DomainEvent[];
  /** Type a line on the CLI and wait until everything it caused has finished. */
  say(text: string, overrides?: Parameters<CliSource['say']>[1]): Promise<'accepted' | 'duplicate'>;
  /** Wait until the engine and the fake runtime are both quiet. */
  settle(): Promise<void>;
  /** Move the manual clock forward. */
  advance(ms: number): void;
  stop(): Promise<void>;
}

/**
 * A running Fyllo engine with the in-memory store, the fake runtime and a CLI Source, plus a
 * manual clock and counter ids (`id-1`, `id-2`, …), so scenario tests are deterministic.
 */
export async function createHarness(options: HarnessOptions): Promise<Harness> {
  let now = (options.start ?? new Date('2026-01-01T00:00:00Z')).getTime();
  let ids = 0;
  const store = memoryStore();
  const runtimeOptions: FakeRuntimeOptions = {};
  if (options.scripts) runtimeOptions.scripts = options.scripts;
  if (options.capabilities) runtimeOptions.capabilities = options.capabilities;
  const runtime = fakeRuntime(runtimeOptions);
  const cli = cliSource();
  const events: DomainEvent[] = [];
  const framework = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: options.gate ?? allowlistGate({ cli: options.allow ?? { humans: ['me'] } }),
    playbooks: options.playbooks,
    observers: [{ on: (e) => void events.push(e) }],
    clock: () => new Date(now),
    newId: () => `id-${++ids}`,
  });
  await framework.start();

  async function settle(): Promise<void> {
    for (let rounds = 0; rounds < 10_000; rounds++) {
      await framework.settle();
      if (!runtime.busy()) return;
      await runtime.settle();
    }
    throw new Error(
      'harness: did not settle after 10000 rounds (a loop between worker and engine?)',
    );
  }

  return {
    framework,
    store,
    runtime,
    cli,
    events,
    async say(text, overrides) {
      const result = await cli.say(text, { at: new Date(now), ...overrides });
      await settle();
      return result;
    },
    settle,
    advance(ms) {
      now += ms;
    },
    stop: () => framework.stop(),
  };
}
