import type { Command } from '../core/commands.js';
import { decide } from '../core/decide.js';
import type { CoreConfig, Transition } from '../core/state.js';
import type { Disposable, SourceId, TicketId } from '../domain/common.js';
import type { Gate } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import { validatePlaybooks } from '../domain/validate-playbook.js';
import { Later, PermanentError, TransientError } from '../spi/errors.js';
import { type Logger, silentLogger } from '../spi/logger.js';
import type { Observer } from '../spi/observer.js';
import type {
  AgentRuntime,
  ModelRef,
  RuntimeEvent,
  SessionSpec,
  ToolGuard,
} from '../spi/runtime.js';
import type { Source } from '../spi/source.js';
import type { Store, StoredEffect } from '../spi/store.js';
import { ulid } from './ids.js';
import { loadState } from './load.js';
import { assignmentCard, inputMessage, workerSystemPrompt } from './prompt.js';
import { reportTool } from './protocol.js';

export interface FrameworkOptions {
  store: Store;
  runtime: AgentRuntime;
  sources: Source[];
  gate: Gate;
  playbooks: Playbook[];
  /** Model per role. Omitted: the runtime's default. */
  roles?: { worker?: { model?: ModelRef } };
  observers?: Observer[];
  log?: Logger;
  /** Defaults to the system clock. Tests pass a fixed or manual clock. */
  clock?: () => Date;
  /** Defaults to ULIDs. Tests pass a counter. */
  newId?: () => string;
}

export interface Framework {
  /** Starts the Sources, subscribes to runtime events and runs pending effects. */
  start(): Promise<void>;
  /** Stops the Sources and waits for queued commands and running effects. */
  stop(): Promise<void>;
  /**
   * Resolves once no command is queued and no effect is due. Runtime turns that are still
   * running can submit more commands afterwards; see `@fyllo-agent/testing` for a harness
   * that waits for both.
   */
  settle(): Promise<void>;
}

/**
 * Assembles a Fyllo engine. M0: one command queue, effects run after commit in order; no
 * retries (a failed effect is parked and logged), no recovery, no lease, no router.
 */
export function createFramework(options: FrameworkOptions): Framework {
  const problems = [
    ...validatePlaybooks(options.playbooks),
    ...duplicateSourceIds(options.sources),
  ];
  if (problems.length > 0) {
    throw new Error(`Invalid Fyllo configuration:\n- ${problems.join('\n- ')}`);
  }

  const { store, runtime } = options;
  const config: CoreConfig = {
    gate: options.gate,
    playbooks: new Map(options.playbooks.map((p) => [p.id, p])),
  };
  const sources = new Map<SourceId, Source>(options.sources.map((s) => [s.id, s]));
  const observers = options.observers ?? [];
  const log = options.log ?? silentLogger;
  const clock = options.clock ?? (() => new Date());
  const newId = options.newId ?? (() => ulid(clock().getTime()));
  const workerModel = options.roles?.worker?.model;

  let started = false;
  let runtimeSubscription: Disposable | undefined;

  // ── Command queue: one command at a time ─────────────────────────────────────

  let tail: Promise<unknown> = Promise.resolve();
  let queued = 0;

  function submit(command: Command): Promise<Transition> {
    queued += 1;
    const result = tail.then(() => applyCommand(command));
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      queued -= 1;
    });
  }

  async function applyCommand(command: Command): Promise<Transition> {
    const env = { now: clock(), newId };
    const transition = await store.transaction(async (tx) => {
      const state = await loadState(tx, config, command);
      const t = decide(state, command, env);
      for (const doc of t.changes.triggers) await tx.triggers.put(doc);
      for (const doc of t.changes.threads) await tx.threads.put(doc);
      for (const doc of t.changes.tickets) await tx.tickets.put(doc);
      for (const doc of t.changes.decisions) await tx.decisions.put(doc);
      if (t.effects.length > 0) await tx.effects.enqueue(t.effects, env.now);
      return t;
    });
    for (const event of transition.events) {
      for (const observer of observers) {
        try {
          await observer.on(event);
        } catch (error) {
          log.error('observer failed', { event: event.type, error: String(error) });
        }
      }
    }
    if (transition.effects.length > 0) kick();
    return transition;
  }

  // ── Effect dispatcher: runs after commit, one effect at a time ───────────────

  let dispatching: Promise<void> | undefined;
  let kickedWhileDispatching = false;

  function kick(): void {
    if (!started) return;
    if (dispatching) {
      kickedWhileDispatching = true;
      return;
    }
    dispatching = drainEffects().finally(() => {
      dispatching = undefined;
      if (kickedWhileDispatching) {
        kickedWhileDispatching = false;
        kick();
      }
    });
  }

  async function drainEffects(): Promise<void> {
    for (;;) {
      const batch = await store.transaction((tx) => tx.effects.due(clock(), 20));
      if (batch.length === 0) return;
      for (const effect of batch) await runEffect(effect);
    }
  }

  async function runEffect(effect: StoredEffect): Promise<void> {
    try {
      await effectHandlers[effect.kind](effect as never);
      await store.transaction((tx) => tx.effects.complete(effect));
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      if (error instanceof Later)
        log.info('effect postponed', { kind: effect.kind, key: effect.key, message });
      else log.error('effect failed', { kind: effect.kind, key: effect.key, message });
      // M0: no retries. Parked effects stay in the queue with their error.
      await store.transaction((tx) => tx.effects.fail(effect, message, null));
    }
  }

  type Handler<K extends StoredEffect['kind']> = (
    e: Extract<StoredEffect, { kind: K }>,
  ) => Promise<void>;
  const effectHandlers: { [K in StoredEffect['kind']]: Handler<K> } = {
    async launch({ payload }) {
      const { ticket, origin } = await store.transaction(async (tx) => {
        const ticket = await tx.tickets.get(payload.ticket);
        const origin = ticket && (await tx.triggers.get(ticket.origin));
        return { ticket, origin };
      });
      const assignment = ticket?.assignments.find((a) => a.id === payload.assignment);
      if (ticket?.status !== 'open' || assignment?.status !== 'pending') return;
      const playbook = config.playbooks.get(ticket.mandate.playbook);
      if (!playbook)
        throw new PermanentError(`playbook '${ticket.mandate.playbook}' is not configured`);

      const tools = [
        reportTool(async (report) => {
          const t = await submit({ type: 'WorkerReported', ticket: ticket.id, report });
          return t.reply;
        }),
      ];
      const spec: SessionSpec = {
        key: assignment.session,
        role: 'worker',
        system: workerSystemPrompt(playbook, ticket),
        tools,
        builtinTools: [],
        guard: allowOnly(tools.map((t) => t.name)),
      };
      if (workerModel) spec.model = workerModel;
      const session = await runtime.openSession(spec);
      // Record the start before the card goes out, so the turn's events find a running assignment.
      await submit({ type: 'AssignmentStarted', ticket: ticket.id, assignment: assignment.id });
      await runtime.send(
        session,
        { id: `card:${assignment.id}`, text: assignmentCard(ticket, origin) },
        'queue',
      );
    },

    async deliver_input({ payload }) {
      const { ticket, trigger } = await store.transaction(async (tx) => {
        const ticket = await tx.tickets.get(payload.ticket);
        const input = ticket?.inputs.find((i) => i.id === payload.input);
        const trigger = input?.trigger && (await tx.triggers.get(input.trigger));
        return { ticket, trigger };
      });
      const input = ticket?.inputs.find((i) => i.id === payload.input);
      const assignment = ticket?.assignments.find((a) => a.id === payload.assignment);
      // Stale: the ticket ended or the assignment changed since the effect was queued.
      if (ticket?.status !== 'open' || !input || assignment?.status !== 'running') return;
      await runtime.send(
        { key: assignment.session },
        { id: input.id, text: inputMessage(input, trigger) },
        payload.mode,
      );
    },

    async send_message({ payload: { message } }) {
      const source = sources.get(message.to.source);
      if (!source) throw new PermanentError(`no source '${message.to.source}'`);
      const result = await source.send(message);
      if (!result.ok) {
        throw result.retry ? new TransientError(result.reason) : new PermanentError(result.reason);
      }
    },

    async close_session({ payload }) {
      await runtime.close({ key: payload.session });
    },

    async router_relay() {
      throw new Later('the router is not available yet (M1)');
    },
  };

  // ── Runtime events → commands ────────────────────────────────────────────────

  function onRuntimeEvent(event: RuntimeEvent): void {
    const ticket = ticketOfSession(event.session);
    if (!ticket) return;
    let command: Command | undefined;
    switch (event.type) {
      case 'turn.started':
        command = { type: 'TurnStarted', ticket };
        break;
      case 'turn.ended':
        command = {
          type: 'TurnEnded',
          ticket,
          consumeDelivered: !runtime.capabilities.inputConsumed,
        };
        if (event.lastText !== undefined) command.lastText = event.lastText;
        break;
      case 'input.consumed':
        if (!event.messageId.startsWith('card:')) {
          command = { type: 'InputConsumed', ticket, input: event.messageId };
        }
        break;
      case 'error':
        log.warn('runtime error', { session: event.session, message: event.message });
        break;
    }
    if (command) {
      submit(command).catch((error) =>
        log.error('command failed', { command: command.type, error: String(error) }),
      );
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  return {
    async start() {
      if (started) throw new Error('already started');
      started = true;
      runtimeSubscription = runtime.onEvent(onRuntimeEvent);
      for (const source of sources.values()) {
        await source.start({
          log,
          async receive(trigger) {
            const { reply } = await submit({ type: 'Receive', source: source.id, trigger });
            if (reply?.type !== 'receive') throw new Error('Receive returned no reply');
            if (reply.result === 'rejected') throw new PermanentError(reply.reason);
            return reply.result;
          },
        });
      }
      kick();
    },

    async stop() {
      for (const source of sources.values()) await source.stop();
      await this.settle();
      await runtimeSubscription?.dispose();
      started = false;
    },

    async settle() {
      for (;;) {
        await tail;
        if (dispatching) await dispatching;
        if (queued > 0 || dispatching) continue;
        if (!started) return;
        const due = await store.transaction((tx) => tx.effects.due(clock(), 1));
        if (due.length === 0) return;
        kick();
      }
    },
  };
}

function ticketOfSession(session: string): TicketId | undefined {
  return session.startsWith('worker:') ? session.slice('worker:'.length) : undefined;
}

function allowOnly(names: string[]): ToolGuard {
  return async ({ tool }) =>
    names.includes(tool)
      ? { allow: true }
      : { allow: false, reason: `tool '${tool}' is not available` };
}

function duplicateSourceIds(sources: Source[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const source of sources) {
    if (seen.has(source.id)) problems.push(`source '${source.id}': duplicate id`);
    seen.add(source.id);
  }
  return problems;
}
