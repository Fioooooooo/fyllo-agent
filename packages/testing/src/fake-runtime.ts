import type { ToolResult } from '@fyllo-agent/core';
import type {
  AgentMessage,
  AgentRuntime,
  PromptSection,
  RuntimeCapabilities,
  RuntimeEvent,
  SessionSpec,
} from '@fyllo-agent/core/spi';

/** One thing a scripted Router or Worker does in a turn. */
export type Step =
  /** Call a tool. The guard runs first. */
  | { tool: string; args: unknown }
  /** Assistant text. The last one becomes the turn's `lastText`. */
  | { text: string }
  /** Pause until the promise settles or the turn is interrupted. */
  | { until: Promise<unknown> }
  /**
   * The turn fails: the runtime emits `error` (transient unless `transient: false`) and the
   * turn is over, without `turn.ended`. Later steps don't run.
   */
  | { error: string; transient?: boolean };

/** What a function turn can see. */
export interface TurnView {
  /** Messages that started or arrived for this turn (the assignment card, Inputs). */
  messages: AgentMessage[];
  spec: SessionSpec;
  /** `spec.context()` at the start of the turn: current stage and policy sections. */
  context: PromptSection[];
  /** Earlier turns of this session. */
  history: TurnRecord[];
}

/** A scripted turn: fixed steps, or a function that decides from what the session received. */
export type Turn = Step[] | ((view: TurnView) => Step[] | Promise<Step[]>);

export interface ToolCallRecord {
  tool: string;
  args: unknown;
  allowed: boolean;
  result: ToolResult | { denied: string } | { error: string };
}

export interface TurnRecord {
  messages: AgentMessage[];
  calls: ToolCallRecord[];
  /**
   * `spec.context()` per simulated model request: one at the start of the turn and one after
   * each tool call, as a real model loop would request it.
   */
  contexts: PromptSection[][];
  lastText?: string;
  /** No scripted turn was left for this one. */
  unscripted?: boolean;
  /** The scripted function threw. */
  error?: string;
  /** The turn failed with a scripted `error` step. */
  failed?: string;
}

export interface FakeSession {
  key: string;
  spec: SessionSpec;
  turns: TurnRecord[];
  closed: boolean;
}

export interface FakeRuntimeOptions {
  /** Scripts in session-open order: the first Router or Worker opened plays `scripts[0]`, … */
  scripts?: Turn[][];
  /** Override capabilities. Default: steer and inputConsumed on, everything else off. */
  capabilities?: Partial<RuntimeCapabilities>;
}

export interface FakeRuntime extends AgentRuntime {
  /** Sessions in open order. A key appears again when a closed session is reopened. */
  readonly sessions: FakeSession[];
  /** The latest session with this key. */
  session(key: string): FakeSession | undefined;
  /** Add turns to an open session's script (by key), or queue them as the script of a session opened later. */
  script(turns: Turn[], key?: string): void;
  /** A turn is running or a delivered message is waiting for one. */
  busy(): boolean;
  /** Resolves when no turn is running and no message waits. */
  settle(): Promise<void>;
  /** Turns that found no script left, by session key. Tests should usually expect none. */
  unscripted(): string[];
  /** Errors thrown by scripted function turns, as `<session>: <error>`. Tests should expect none. */
  scriptErrors(): string[];
  /**
   * Simulates the process dying: no more events, turns stop where they are, tool calls and
   * sends fail. `busy()` is false from then on.
   */
  kill(): void;
}

interface Live extends FakeSession {
  script: Turn[];
  inbox: AgentMessage[];
  seen: Set<string>;
  inTurn: boolean;
  scheduled: boolean;
  interrupt?: () => void;
}

/**
 * An `AgentRuntime` that plays scripted turns: no model, no tokens. Each message delivered to
 * an idle session starts a turn; messages arriving during a turn are played in the next one.
 * Tool calls go through the session's guard and the framework's real tool bindings.
 */
export function fakeRuntime(options: FakeRuntimeOptions = {}): FakeRuntime {
  const capabilities: RuntimeCapabilities = {
    steer: true,
    resume: false,
    subagents: false,
    usage: false,
    inputConsumed: true,
    ...options.capabilities,
  };
  const pendingScripts = [...(options.scripts ?? [])];
  const sessions: Live[] = [];
  const handlers = new Set<(e: RuntimeEvent) => void>();
  let running = 0;
  let waiters: (() => void)[] = [];

  let killed = false;
  const emit = (e: RuntimeEvent) => {
    if (killed) return;
    for (const h of handlers) h(e);
  };
  /** The latest session with this key: a key can be reopened after it was closed. */
  const find = (key: string) => sessions.findLast((s) => s.key === key);
  const isBusy = () =>
    !killed &&
    (running > 0 ||
      sessions.some((s) => !s.closed && (s.inTurn || s.scheduled || s.inbox.length > 0)));
  const notify = () => {
    if (isBusy()) return;
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve();
  };

  function schedule(session: Live): void {
    if (session.inTurn || session.scheduled || session.closed) return;
    session.scheduled = true;
    running += 1;
    setImmediate(() => {
      session.scheduled = false;
      play(session).finally(() => {
        running -= 1;
        notify();
      });
    });
  }

  async function play(session: Live): Promise<void> {
    if (session.closed || session.inbox.length === 0) return;
    session.inTurn = true;
    const interrupted = new Promise<void>((resolve) => {
      session.interrupt = () => {
        session.interrupt = undefined;
        resolve();
      };
    });
    const messages = session.inbox.splice(0);
    const record: TurnRecord = { messages, calls: [], contexts: [] };
    session.turns.push(record);
    emit({ type: 'turn.started', session: session.key });
    if (capabilities.inputConsumed) {
      for (const m of messages)
        emit({ type: 'input.consumed', session: session.key, messageId: m.id });
    }

    const turn = session.script.shift();
    if (!turn) record.unscripted = true;
    const history = session.turns.slice(0, -1);
    if (!(await requestContext(session, record))) return;
    const context = record.contexts[0] ?? [];
    let steps: Step[] = [];
    try {
      steps =
        typeof turn === 'function'
          ? await turn({ messages, spec: session.spec, context, history })
          : (turn ?? []);
    } catch (error) {
      // A broken script must not hang the test: record it and end the turn.
      record.error = String(error);
    }

    for (const step of steps) {
      if (killed) return;
      if (!session.interrupt) break;
      if ('until' in step) {
        await Promise.race([step.until, interrupted]);
        continue;
      }
      if ('error' in step) {
        record.failed = step.error;
        endTurn(session, {
          type: 'error',
          session: session.key,
          transient: step.transient ?? true,
          message: step.error,
        });
        return;
      }
      if ('text' in step) {
        record.lastText = step.text;
        continue;
      }
      record.calls.push(await callTool(session, step.tool, step.args));
      if (!(await requestContext(session, record))) return;
    }

    const ended: RuntimeEvent = { type: 'turn.ended', session: session.key };
    if (record.lastText !== undefined) ended.lastText = record.lastText;
    endTurn(session, ended);
  }

  /** Ends the turn with its last event, and plays the next one when messages wait. */
  function endTurn(session: Live, event: RuntimeEvent): void {
    session.interrupt = undefined;
    session.inTurn = false;
    emit(event);
    if (session.inbox.length > 0) schedule(session);
  }

  /**
   * One simulated model request: render the volatile sections. If that fails, the turn fails
   * like a real request would, with a transient runtime error.
   */
  async function requestContext(session: Live, record: TurnRecord): Promise<boolean> {
    try {
      record.contexts.push(await session.spec.context());
      return true;
    } catch (error) {
      if (killed) return false;
      record.failed = `context: ${String(error)}`;
      endTurn(session, {
        type: 'error',
        session: session.key,
        transient: true,
        message: record.failed,
      });
      return false;
    }
  }

  async function callTool(session: Live, tool: string, args: unknown): Promise<ToolCallRecord> {
    if (killed) return { tool, args, allowed: false, result: { error: 'runtime killed' } };
    const verdict = await session.spec.guard({ session: session.key, tool, args });
    if (!verdict.allow) {
      emit({ type: 'tool.called', session: session.key, tool, ok: false });
      return { tool, args, allowed: false, result: { denied: verdict.reason } };
    }
    const binding = session.spec.tools.find((t) => t.name === tool);
    try {
      if (!binding) throw new Error(`no tool '${tool}' in this session`);
      const result = await binding.invoke(args);
      emit({ type: 'tool.called', session: session.key, tool, ok: result.isError !== true });
      return { tool, args, allowed: true, result };
    } catch (error) {
      emit({ type: 'tool.called', session: session.key, tool, ok: false });
      return { tool, args, allowed: true, result: { error: String(error) } };
    }
  }

  return {
    capabilities,
    sessions,

    async openSession(spec) {
      const existing = find(spec.key);
      if (existing && !existing.closed) return { key: spec.key };
      const session: Live = {
        key: spec.key,
        spec,
        turns: [],
        closed: false,
        script: [...(pendingScripts.shift() ?? [])], // copied: scripts may be shared between sessions
        inbox: [],
        seen: new Set(),
        inTurn: false,
        scheduled: false,
      };
      sessions.push(session);
      return { key: spec.key };
    },

    async send(handle, msg) {
      if (killed) throw new Error('runtime killed (simulated crash)');
      const session = find(handle.key);
      if (!session || session.closed) throw new Error(`no open session '${handle.key}'`);
      if (session.seen.has(msg.id)) return; // idempotent on msg.id
      session.seen.add(msg.id);
      session.inbox.push(msg);
      schedule(session);
    },

    async interrupt(handle) {
      find(handle.key)?.interrupt?.();
    },

    async close(handle) {
      const session = find(handle.key);
      if (session) session.closed = true;
      notify();
    },

    onEvent(handler) {
      handlers.add(handler);
      return {
        dispose() {
          handlers.delete(handler);
        },
      };
    },

    session: (key) => find(key),

    script(turns, key) {
      const session = key ? find(key) : undefined;
      if (session) session.script.push(...turns);
      else pendingScripts.push(turns);
    },

    busy: isBusy,

    settle() {
      if (!isBusy()) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },

    kill() {
      killed = true;
      notify();
    },

    scriptErrors: () =>
      sessions.flatMap((s) => s.turns.flatMap((t) => (t.error ? [`${s.key}: ${t.error}`] : []))),

    unscripted: () => sessions.flatMap((s) => s.turns.filter((t) => t.unscripted).map(() => s.key)),
  };
}
