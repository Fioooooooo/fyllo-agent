import type { Disposable } from '../domain/common.js';
import { PermanentError } from '../spi/errors.js';
import { type Logger, silentLogger } from '../spi/logger.js';
import type { ModelClient, ModelMessage, ModelToolCall } from '../spi/model.js';
import type {
  AgentMessage,
  AgentRuntime,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  SessionSpec,
} from '../spi/runtime.js';

export interface LoopOptions {
  /** The model for sessions whose `SessionSpec.model` is omitted. */
  model?: ModelRef;
  /** Model requests per turn before the turn fails with a permanent error. Default 50. */
  maxSteps?: number;
  log?: Logger;
}

export interface LoopRuntime extends AgentRuntime {
  /** A turn is running or a message waits for one. */
  busy(): boolean;
  /** Resolves when no turn is running and no message waits. */
  idle(): Promise<void>;
}

interface Session {
  key: string;
  spec: SessionSpec;
  model: ModelRef;
  transcript: ModelMessage[];
  seen: Set<string>;
  /** Join the running turn before its next model request. */
  steer: AgentMessage[];
  /** Start the next turn. */
  queue: AgentMessage[];
  abort?: AbortController;
  running: boolean;
  closed: boolean;
}

const DEFAULT_MAX_STEPS = 50;

/**
 * Turns a `ModelClient` into an `AgentRuntime` (design 02, "Model clients and the loop
 * helper"). Per turn: request a step, run the tool calls through the guard, repeat until the
 * model answers without tool calls. Steered messages join before the next request; queued
 * ones start the next turn. Transcripts live in memory: `resume` is false, so after a restart
 * the framework starts a fresh session with a recovery note.
 */
export function loopRuntime(client: ModelClient, options: LoopOptions = {}): LoopRuntime {
  const capabilities: RuntimeCapabilities = {
    steer: true,
    resume: false,
    builtinTools: [],
    subagents: false,
    usage: true,
    inputConsumed: true,
  };
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const log = options.log ?? silentLogger;
  const sessions = new Map<string, Session>();
  const handlers = new Set<(e: RuntimeEvent) => void>();
  let waiters: (() => void)[] = [];

  const emit = (event: RuntimeEvent) => {
    for (const handler of handlers) {
      try {
        handler(event);
      } catch (error) {
        log.error('runtime event handler failed', { event: event.type, error: String(error) });
      }
    }
  };
  const isBusy = () =>
    [...sessions.values()].some((s) => !s.closed && (s.running || s.queue.length > 0));
  const notify = () => {
    if (isBusy()) return;
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve();
  };

  function startTurn(session: Session): void {
    if (session.running || session.closed || session.queue.length === 0) return;
    session.running = true;
    runTurn(session).finally(() => {
      session.running = false;
      session.abort = undefined;
      startTurn(session);
      notify();
    });
  }

  async function runTurn(session: Session): Promise<void> {
    const abort = new AbortController();
    session.abort = abort;
    const { key, spec } = session;
    const starting = session.queue.splice(0);
    emit({ type: 'turn.started', session: key });
    let lastText: string | undefined;
    try {
      for (let step = 0; ; step++) {
        for (const msg of [...starting.splice(0), ...session.steer.splice(0)]) {
          session.transcript.push({ role: 'user', text: msg.text });
          emit({ type: 'input.consumed', session: key, messageId: msg.id });
        }
        if (abort.signal.aborted) break;
        if (step >= maxSteps) {
          fail(session, false, `the turn used ${maxSteps} model steps without finishing`);
          return;
        }
        const context = await spec.context();
        const response = await client.complete({
          model: session.model,
          system: spec.system,
          context,
          messages: session.transcript.map((m) => structuredClone(m)),
          tools: spec.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
          signal: abort.signal,
        });
        emit({ type: 'usage', session: key, ...response.usage });
        const assistant: ModelMessage = { role: 'assistant', toolCalls: response.toolCalls };
        if (response.text !== undefined) {
          assistant.text = response.text;
          lastText = response.text;
        }
        session.transcript.push(assistant);
        if (response.finish === 'error') {
          fail(session, true, 'the model reported a failed generation');
          return;
        }
        if (response.toolCalls.length === 0) break;
        for (const call of response.toolCalls) {
          session.transcript.push(await runTool(session, call, abort.signal));
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        fail(session, !(error instanceof PermanentError), errorMessage(error));
        return;
      }
    }
    if (session.closed) return;
    // Messages steered after the last request start the next turn.
    session.queue.unshift(...session.steer.splice(0));
    const ended: RuntimeEvent = { type: 'turn.ended', session: key };
    if (lastText !== undefined) ended.lastText = lastText;
    emit(ended);
  }

  /**
   * The turn failed: emit `error` instead of `turn.ended`. The session takes no more messages;
   * the framework closes it and retries in a fresh one, redelivering unconsumed Inputs.
   */
  function fail(session: Session, transient: boolean, message: string): void {
    session.queue.length = 0;
    session.steer.length = 0;
    session.closed = true;
    emit({ type: 'error', session: session.key, transient, message });
  }

  async function runTool(
    session: Session,
    call: ModelToolCall,
    signal: AbortSignal,
  ): Promise<ModelMessage> {
    const { key, spec } = session;
    const result = (text: string, isError = false): ModelMessage => {
      const m: ModelMessage = { role: 'tool', toolCallId: call.id, toolName: call.name, text };
      if (isError) m.isError = true;
      return m;
    };
    const verdict = await spec.guard({ session: key, tool: call.name, args: call.args });
    if (!verdict.allow) {
      emit({ type: 'tool.called', session: key, tool: call.name, ok: false });
      return result(`Not allowed: ${verdict.reason}`, true);
    }
    const binding = spec.tools.find((t) => t.name === call.name);
    if (!binding) {
      emit({ type: 'tool.called', session: key, tool: call.name, ok: false });
      return result(`There is no tool '${call.name}'.`, true);
    }
    try {
      const output = await binding.invoke(call.args, { signal });
      const ok = output.isError !== true;
      emit({ type: 'tool.called', session: key, tool: call.name, ok });
      return result(output.text, !ok);
    } catch (error) {
      emit({ type: 'tool.called', session: key, tool: call.name, ok: false });
      return result(`The tool failed: ${errorMessage(error)}`, true);
    }
  }

  return {
    capabilities,

    async openSession(spec) {
      const existing = sessions.get(spec.key);
      if (existing && !existing.closed) return { key: spec.key };
      const model = spec.model ?? options.model;
      if (!model) {
        throw new PermanentError(
          `no model for session '${spec.key}': set roles.worker.model in createFramework, or loopRuntime({ model })`,
        );
      }
      sessions.set(spec.key, {
        key: spec.key,
        spec,
        model,
        transcript: [],
        seen: new Set(),
        steer: [],
        queue: [],
        running: false,
        closed: false,
      });
      return { key: spec.key };
    },

    async send(handle, msg, mode) {
      const session = sessions.get(handle.key);
      if (!session || session.closed) throw new Error(`no open session '${handle.key}'`);
      if (session.seen.has(msg.id)) return;
      session.seen.add(msg.id);
      if (session.running && mode === 'steer') session.steer.push(msg);
      else session.queue.push(msg);
      startTurn(session);
    },

    async interrupt(handle) {
      sessions.get(handle.key)?.abort?.abort(new Error('interrupted'));
    },

    async close(handle) {
      const session = sessions.get(handle.key);
      if (!session) return;
      session.closed = true;
      session.abort?.abort(new Error('session closed'));
      sessions.delete(handle.key);
      notify();
    },

    onEvent(handler): Disposable {
      handlers.add(handler);
      return {
        dispose() {
          handlers.delete(handler);
        },
      };
    },

    busy: isBusy,

    idle() {
      if (!isBusy()) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
