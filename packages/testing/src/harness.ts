import {
  type AllowlistEntry,
  allowlistGate,
  createFramework,
  type DomainEvent,
  type Framework,
  type Gate,
  type Playbook,
  type ToolDefinition,
} from '@fyllo-agent/core';
import { type CliSource, cliSource } from './cli-source.js';
import { type FakeRuntime, type FakeRuntimeOptions, fakeRuntime } from './fake-runtime.js';
import { type MemoryStore, memoryStore } from './memory-store.js';

export interface HarnessOptions {
  playbooks: Playbook[];
  /** Host tools for the playbooks' `tools` (see `createFramework`). */
  tools?: ToolDefinition[];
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
  /** The running engine. Replaced by `restart()`. */
  readonly framework: Framework;
  /** The engine's fake runtime. Replaced by `restart()`. */
  readonly runtime: FakeRuntime;
  /** The database, for `snapshot()`. Engines use their own handles on it. */
  store: MemoryStore;
  cli: CliSource;
  /** Every DomainEvent, in order, across restarts. */
  events: DomainEvent[];
  /** Type a line on the CLI and wait until everything it caused has finished. */
  say(text: string, overrides?: Parameters<CliSource['say']>[1]): Promise<'accepted' | 'duplicate'>;
  /** Wait until the engine and the fake runtime are both quiet. */
  settle(): Promise<void>;
  /** Move the manual clock forward. */
  advance(ms: number): void;
  /**
   * Simulates `kill -9` of the engine process: its store handle and runtime die where they
   * are, in the middle of whatever they were doing. Nothing is stopped or released.
   */
  crash(): void;
  /**
   * Starts a new engine on the same store with a new fake runtime, as a restarted process
   * would: it waits out the old engine's lease (the clock moves past it) and recovers.
   */
  restart(options?: Pick<FakeRuntimeOptions, 'scripts' | 'capabilities'>): Promise<void>;
  stop(): Promise<void>;
}

/** The harness's engine lease. Short, so `restart()` after `crash()` doesn't wait. */
const LEASE_TTL_MS = 30;

/**
 * A running Fyllo engine with the in-memory store, the fake runtime and a CLI Source, plus a
 * manual clock and counter ids (`id-1`, `id-2`, …), so scenario tests are deterministic.
 */
export async function createHarness(options: HarnessOptions): Promise<Harness> {
  let now = (options.start ?? new Date('2026-01-01T00:00:00Z')).getTime();
  const clock = () => new Date(now);
  let ids = 0;
  const store = memoryStore({ clock });
  const cli = cliSource();
  const events: DomainEvent[] = [];
  const gate = options.gate ?? allowlistGate({ cli: options.allow ?? { humans: ['me'] } });

  function engine(runtimeOptions: FakeRuntimeOptions) {
    const handle = store.connect();
    const runtime = fakeRuntime(runtimeOptions);
    const framework = createFramework({
      store: handle,
      runtime,
      sources: [cli],
      gate,
      playbooks: options.playbooks,
      tools: options.tools ?? [],
      observers: [{ on: (e) => void events.push(e) }],
      clock,
      newId: () => `id-${++ids}`,
      lease: { ttlMs: LEASE_TTL_MS },
    });
    return { handle, runtime, framework };
  }

  const runtimeOptions = (o: Pick<FakeRuntimeOptions, 'scripts' | 'capabilities'>) => {
    const r: FakeRuntimeOptions = {};
    if (o.scripts) r.scripts = o.scripts;
    if (o.capabilities) r.capabilities = o.capabilities;
    return r;
  };

  let current = engine(runtimeOptions(options));
  await current.framework.start();

  async function settle(): Promise<void> {
    for (let rounds = 0; rounds < 10_000; rounds++) {
      await current.framework.settle();
      if (!current.runtime.busy()) return;
      await current.runtime.settle();
    }
    throw new Error(
      'harness: did not settle after 10000 rounds (a loop between worker and engine?)',
    );
  }

  return {
    get framework() {
      return current.framework;
    },
    get runtime() {
      return current.runtime;
    },
    store,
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
    crash() {
      current.handle.kill();
      current.runtime.kill();
    },
    async restart(o = {}) {
      now += LEASE_TTL_MS + 1;
      current = engine(runtimeOptions(o));
      await current.framework.start();
      await settle();
    },
    stop: () => current.framework.stop(),
  };
}
