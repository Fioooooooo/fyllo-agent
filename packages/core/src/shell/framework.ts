import type { Command } from '../core/commands.js';
import { decide } from '../core/decide.js';
import { type EffectKind, ticketOfEffect } from '../core/effects.js';
import type { CoreConfig, Transition } from '../core/state.js';
import type { Disposable, SourceId, ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord, DomainEvent } from '../domain/events.js';
import type { Gate } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import { type Decision, type Ticket, ticketInfo } from '../domain/ticket.js';
import type { Trigger } from '../domain/trigger.js';
import { validatePlaybooks } from '../domain/validate-playbook.js';
import { Later, PermanentError, TransientError } from '../spi/errors.js';
import { type Logger, silentLogger } from '../spi/logger.js';
import type { Observer } from '../spi/observer.js';
import type {
  AgentRuntime,
  ModelRef,
  PromptSection,
  RuntimeEvent,
  SessionSpec,
  ToolBinding,
  ToolGuard,
  ToolResult,
} from '../spi/runtime.js';
import type { SecretResolver } from '../spi/secrets.js';
import type { Source } from '../spi/source.js';
import type { DecisionQuery, KeyValue, Lease, Store, StoredEffect } from '../spi/store.js';
import type { ToolDefinition } from '../spi/tools.js';
import type { WorkspaceHandle, WorkspaceProvider } from '../spi/workspace.js';
import { createDispatcher, type Dispatcher, type EffectOutcome } from './dispatcher.js';
import { ulid } from './ids.js';
import { loadState } from './load.js';
import { assignmentCard, inputMessage, workerContext, workerSystem } from './prompt.js';
import { ackTool, handbackTool, reportTool } from './protocol.js';
import { type ReadRequest, readTool, resolveSourceRead, type SourceReadScope } from './read.js';
import {
  createRedactor,
  type RedactionOptions,
  type Redactor,
  redactionProblems,
  secretsFor,
  secretsProblems,
} from './redact.js';
import { actionsOf, bindTool, prepareTools, type ToolLedger } from './tools.js';

export interface FrameworkOptions {
  store: Store;
  runtime: AgentRuntime;
  sources: Source[];
  gate: Gate;
  playbooks: Playbook[];
  /**
   * Host tools: the application's own and those of Fyllo's packages. A playbook gives them to
   * its workers by name (`Playbook.tools`). Checked at startup: names, duplicates, and that
   * every input converts to JSON Schema.
   */
  tools?: ToolDefinition[];
  /**
   * Workspace providers, by `kind`. A playbook with `workspace: '<kind>'` gets a workspace per
   * ticket: prepared before its worker starts, released when the ticket ends (destroyed when
   * done, dropped or closed; kept when failed or stopped). Its worker gets the provider's
   * tools and its `describe`.
   */
  workspaces?: WorkspaceProvider[];
  /**
   * Where host tools get credentials (`ToolContext.secrets`): a `SecretResolver` (a vault, a
   * KMS) or a record of names and values. Every value is redacted from what the model sees,
   * from stored tool results and from outgoing messages: a record's from the start, a
   * resolver's once a tool resolved it.
   */
  secrets?: SecretResolver | Record<string, string>;
  /**
   * More to redact besides the secrets and the built-in token patterns: `values` (at least 8
   * characters each) and `patterns` (a named group `keep` stays).
   */
  redact?: RedactionOptions;
  /** Model per role. Omitted: the runtime's default. */
  roles?: { worker?: { model?: ModelRef } };
  /** Application parts of the agents' system prompts (design 04, "Prompt assembly"). */
  prompt?: {
    /**
     * The team section: Markdown, shown to every worker after the framework's base section and
     * before the playbook. Communication style, scope, delivery requirements.
     */
    team?: string;
  };
  observers?: Observer[];
  log?: Logger;
  /** Defaults to the system clock. Tests pass a fixed or manual clock. */
  clock?: () => Date;
  /** Defaults to ULIDs. Tests pass a counter. */
  newId?: () => string;
  /** Effect dispatcher tuning (design 04, "Durability"). */
  effects?: {
    /** Effects running at once. Default 8. */
    concurrency?: number;
    /** Transient failures retry after `min(maxMs, baseMs · 2^attempts)`. Default 1 s, 5 min. */
    backoff?: { baseMs: number; maxMs: number };
    /** Delay after a `Later` without `retryAfterMs`. Default 30 s. */
    laterMs?: number;
  };
  /** The engine lease (design 02, "the lease"): one active engine per store. */
  lease?: {
    /** Default `'engine'`. Engines with different names don't exclude each other. */
    name?: string;
    /** Unique per process. Default: the process id plus a random ULID. */
    owner?: string;
    /** Default 15 s. A standby takes over at most this long after the active engine died. */
    ttlMs?: number;
  };
}

export interface Framework {
  /**
   * Waits for the engine lease (a standby waits here while another engine is active), then
   * starts the Sources, subscribes to runtime events and runs pending effects.
   */
  start(): Promise<void>;
  /**
   * Stops the Sources, waits for queued commands and running effects, and releases the
   * lease. Called while `start()` still waits for the lease, it makes `start()` reject.
   */
  stop(): Promise<void>;
  /**
   * Resolves if another engine took the lease over (after this one missed its renewals). The
   * engine has then stopped itself and can no longer write; exit the process and let your
   * supervisor restart it.
   */
  readonly lost: Promise<void>;
  /**
   * What happened to a Trigger: delivered to which tickets, owned, the Gate's admission, the
   * Decision, or waiting for the router. Answers "why didn't the agent react?".
   */
  disposition(trigger: TriggerId): Promise<DispositionRecord | undefined>;
  /**
   * Recorded Decisions, newest first, filtered by `query`. For example, every `would_accept`
   * of a playbook in `observe` mode, to review before switching it to `auto`.
   */
  decisions(query?: DecisionQuery): Promise<Decision[]>;
  /** A stored Trigger, or `undefined` for an id that never arrived. */
  trigger(id: TriggerId): Promise<Trigger | undefined>;
  /**
   * Resolves once no command is queued and no effect is due. Runtime turns that are still
   * running can submit more commands afterwards; see `@fyllo-agent/testing` for a harness
   * that waits for both.
   */
  settle(): Promise<void>;
}

/**
 * Assembles a Fyllo engine: one active engine per store (the lease); one command queue;
 * effects run after commit, concurrently per `orderKey`, with retries and backoff; open
 * tickets recover on start. Not yet: the router.
 */
export function createFramework(options: FrameworkOptions): Framework {
  const hostTools = prepareTools(options.tools ?? [], options.playbooks, options.workspaces);
  const problems = [
    ...validatePlaybooks(options.playbooks),
    ...hostTools.problems,
    ...builtinToolProblems(options.playbooks, options.runtime.capabilities.builtinTools),
    ...duplicateSourceIds(options.sources),
    ...sourceReadProblems(options.sources),
    ...secretsProblems(options.secrets),
    ...redactionProblems(options.redact),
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
  const workspaces = new Map((options.workspaces ?? []).map((w) => [w.kind, w]));
  /** `source/<id>/<key>` for a Thread whose Source has `read` (design 02, v0.25). */
  const sourcePointer = (thread: ThreadRef): string | undefined => {
    const colon = thread.indexOf(':');
    const source = sources.get(thread.slice(0, colon));
    return source?.read ? `source/${source.id}/${thread.slice(colon + 1)}` : undefined;
  };
  /** Reads through a Source within one ticket's Threads, redacted (outside any transaction). */
  const readSource = (ticketId: TicketId, request: ReadRequest, signal: AbortSignal) => {
    const scope: SourceReadScope = {
      sources,
      async threads() {
        const current = await store.transaction((tx) => tx.tickets.get(ticketId));
        return current?.threads.map((t) => t.thread) ?? [];
      },
      redact: (value) => redactor.deep(value),
      log,
    };
    return resolveSourceRead(scope, request, signal);
  };
  /** Worker sessions in a turn in this process, from runtime events. */
  const inTurn = new Set<string>();
  /** Aborts workspace preparation when the engine stops. */
  let stopping = new AbortController();
  const observers = options.observers ?? [];
  const log = options.log ?? silentLogger;
  const redactor = createRedactor(options.redact, log);
  const secrets = secretsFor(options.secrets, redactor);
  const clock = options.clock ?? (() => new Date());
  const newId = options.newId ?? (() => ulid(clock().getTime()));
  const workerModel = options.roles?.worker?.model;
  const promptOptions = options.prompt?.team ? { team: options.prompt.team } : {};
  const leaseName = options.lease?.name ?? 'engine';
  const leaseOwner =
    options.lease?.owner ?? `${globalThis.process?.pid ?? 'engine'}-${ulid(Date.now())}`;
  const leaseTtlMs = options.lease?.ttlMs ?? 15_000;
  let lease: Lease | undefined;
  let waitingForLease: AbortController | undefined;
  let resolveLost!: () => void;
  const lost = new Promise<void>((resolve) => {
    resolveLost = resolve;
  });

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
      for (const doc of t.changes.dispositions) await tx.dispositions.put(doc);
      for (const doc of t.changes.toolCalls) await tx.toolCalls.put(doc);
      if (t.effects.length > 0) await tx.effects.enqueue(t.effects, env.now);
      return t;
    });
    await emit(transition.events);
    if (transition.effects.length > 0) kick();
    return transition;
  }

  async function emit(events: DomainEvent[]): Promise<void> {
    for (const event of events) {
      for (const observer of observers) {
        try {
          await observer.on(event);
        } catch (error) {
          log.error('observer failed', { event: event.type, error: String(error) });
        }
      }
    }
  }

  // ── Effect dispatcher: runs after commit ─────────────────────────────────────

  let dispatcher: Dispatcher | undefined;

  function kick(): void {
    if (started) dispatcher?.kick();
  }

  /** Records failures on the effect's Ticket and reports health (design 04, "Durability"). */
  async function onOutcome(outcome: EffectOutcome): Promise<void> {
    const { effect } = outcome;
    const ref = { kind: effect.kind, key: effect.key };
    const ticket = ticketOfEffect(effect);
    const component = `effect:${effect.kind}`;
    if (outcome.type === 'recovered') {
      if (ticket) await submit({ type: 'EffectRecovered', ticket, effect: ref });
      await emit([{ type: 'health', component, status: 'ok', detail: effect.key }]);
      return;
    }
    const permanent = outcome.type === 'parked';
    if (ticket) {
      await submit({ type: 'EffectFailed', ticket, effect: ref, error: outcome.error, permanent });
    }
    await emit([
      {
        type: 'health',
        component,
        status: permanent ? 'error' : 'degraded',
        detail: `${effect.key}: ${outcome.error}`,
      },
    ]);
  }

  type Handler<K extends EffectKind> = (e: Extract<StoredEffect, { kind: K }>) => Promise<void>;
  const effectHandlers: { [K in EffectKind]: Handler<K> } = {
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
      // Prepared again (idempotent): a restart or a removed container is rebuilt here.
      const workspace = ticket.workspace && (await prepareWorkspace(ticket));

      const ledger: ToolLedger = {
        async start(tool, args, risk) {
          const started: Command = { type: 'ToolCallStarted', ticket: ticket.id, tool, args };
          if (risk) started.risk = risk;
          const { reply } = await submit(started);
          return reply?.type === 'tool_call' ? reply.n : undefined;
        },
        async end(n, ended) {
          await submit({ type: 'ToolCallEnded', ticket: ticket.id, n, ...ended });
        },
      };
      const tools: ToolBinding[] = [
        reportTool(async (report) => {
          const t = await submit({ type: 'WorkerReported', ticket: ticket.id, report });
          return t.reply;
        }),
        ackTool(async (trigger, text) => {
          const t = await submit({ type: 'WorkerAcked', ticket: ticket.id, trigger, text });
          return t.reply;
        }),
        handbackTool(async (trigger, reason) => {
          const t = await submit({ type: 'HandedBack', ticket: ticket.id, trigger, reason });
          return t.reply;
        }),
        readTool(
          (run) =>
            store.transaction(async (tx) => {
              const current = await tx.tickets.get(ticket.id);
              if (!current) return { resource: '', error: 'not_found', message: 'no ticket' };
              // Redacted before `read` pages or cuts anything, so no part of a secret shows.
              return run({
                ticket: redactor.deep(current),
                trigger: async (id) => redactor.deep(await tx.triggers.get(id)),
                thread: async (ref) => redactor.deep(await tx.threads.get(ref)),
                toolCall: async (id) => redactor.deep(await tx.toolCalls.get(id)),
                sourcePointer,
              });
            }),
          (request, signal) => readSource(ticket.id, request, signal),
        ),
        ...[
          ...(playbook.tools ?? []).map((name) => {
            const tool = hostTools.tools.get(name);
            if (!tool) throw new PermanentError(`tool '${name}' is not configured`);
            return tool;
          }),
          ...(ticket.workspace ? (hostTools.workspaceTools.get(ticket.workspace.kind) ?? []) : []),
        ].map((tool) =>
          bindTool(tool, {
            ticketId: ticket.id,
            ledger,
            async ticket() {
              const current = await store.transaction((tx) => tx.tickets.get(ticket.id));
              return ticketInfo(current ?? ticket);
            },
            // Guardrails follow the current playbook, also for tickets of an older version.
            actions: () => actionsOf(config.playbooks.get(playbook.id) ?? playbook),
            log,
            secrets,
            sources: {
              read: (resource, page, signal) =>
                readSource(ticket.id, { ...page, resource }, signal),
            },
            redactor,
            ...(workspace ? { workspace } : {}),
          }),
        ),
      ].map((binding) => redactedBinding(binding, redactor));
      const builtinTools = playbook.builtinTools ?? [];
      const spec: SessionSpec = {
        key: assignment.session,
        role: 'worker',
        system: redactSections(
          workerSystem(playbook, {
            ...promptOptions,
            ...(workspace ? { workspace: workspace.describe } : {}),
          }),
          redactor,
        ),
        context: async () =>
          redactSections(
            workerContext(
              playbook,
              redactor.deep(await store.transaction((tx) => tx.tickets.get(ticket.id))),
            ),
            redactor,
          ),
        tools,
        builtinTools,
        guard: recordRefusals(
          allowOnly([...tools.map((t) => t.name), ...builtinTools]),
          ledger,
          log,
        ),
      };
      if (workspace) spec.workspace = workspace;
      if (workerModel) spec.model = workerModel;
      const session = await runtime.openSession(spec);
      // Record the start before the card goes out, so the turn's events find a running assignment.
      await submit({ type: 'AssignmentStarted', ticket: ticket.id, assignment: assignment.id });
      await runtime.send(
        session,
        {
          id: `card:${assignment.id}`,
          // The documents before the card cuts their text, then the card as a backstop.
          text: redactor.text(
            assignmentCard(redactor.deep(ticket), redactor.deep(origin), sourcePointer),
          ),
        },
        'queue',
      );
    },

    async prepare_workspace({ payload }) {
      const ticket = await store.transaction((tx) => tx.tickets.get(payload.ticket));
      if (ticket?.status !== 'open' || !ticket.workspace) return;
      await prepareWorkspace(ticket);
    },

    async release_workspace({ payload }) {
      const ticket = await store.transaction((tx) => tx.tickets.get(payload.ticket));
      if (!ticket || ticket.workspace?.released) return;
      // Never under a running turn: the turn's end queues the release again.
      if (ticket.assignments.some((a) => inTurn.has(a.session))) {
        throw new Later("the worker's last turn still runs", { retryAfterMs: 1000 });
      }
      const provider = workspaces.get(payload.kind);
      if (!provider) throw new PermanentError(`no workspace provider of kind '${payload.kind}'`);
      await provider.release(ticketInfo(ticket), payload.mode);
      await submit({ type: 'WorkspaceReleased', ticket: ticket.id, mode: payload.mode });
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
        {
          id: input.id,
          text: redactor.text(inputMessage(redactor.deep(input), redactor.deep(trigger))),
        },
        payload.mode,
      );
    },

    async send_message({ payload: { message } }) {
      const source = sources.get(message.to.source);
      if (!source) throw new PermanentError(`no source '${message.to.source}'`);
      const { text, matches } = redactor.scan(message.text);
      if (matches > 0) {
        log.warn('secrets redacted from an outgoing message', {
          message: message.id,
          ticket: message.ticket,
          matches,
        });
      }
      const result = await source.send({ ...message, text });
      if (!result.ok) {
        throw result.retry && !result.gone
          ? new TransientError(result.reason)
          : new PermanentError(result.reason);
      }
      if (message.ticket) {
        await submit({
          type: 'MessageSent',
          ticket: message.ticket,
          message: message.id,
          sourceMessageId: result.messageId,
        });
      }
    },

    async close_session({ payload }) {
      await runtime.close({ key: payload.session });
    },

    async router_relay() {
      // Parked (and reported as health 'error') until the router exists; see design 08.
      throw new PermanentError('the router is not available yet');
    },
  };

  /**
   * Prepares the ticket's workspace (idempotent per ticket) and records it on the ticket when
   * it is new or changed.
   */
  async function prepareWorkspace(ticket: Ticket): Promise<WorkspaceHandle> {
    const kind = ticket.workspace?.kind as string;
    const provider = workspaces.get(kind);
    if (!provider) throw new PermanentError(`no workspace provider of kind '${kind}'`);
    const handle = await provider.prepare(ticketInfo(ticket), stopping.signal);
    const problem = handleProblem(handle);
    if (problem) {
      throw new PermanentError(`workspace '${kind}' returned an invalid handle: ${problem}`);
    }
    const recorded = ticket.workspace;
    if (!recorded?.preparedAt || recorded.id !== handle.id || recorded.cwd !== handle.cwd) {
      const prepared: Command = { type: 'WorkspacePrepared', ticket: ticket.id, id: handle.id };
      if (handle.cwd !== undefined) prepared.cwd = handle.cwd;
      await submit(prepared);
    }
    return handle;
  }

  // ── Recovery on start (design 04, "Recovery") ───────────────────────────────

  /**
   * Every open ticket whose worker was running when the host stopped gets a new Assignment and
   * a recovery note. Queued effects resume on their own: they are still in the table.
   */
  async function recoverTickets(): Promise<void> {
    const open = await store.transaction((tx) => tx.tickets.listOpen());
    let recovered = 0;
    for (const ticket of open) {
      if (!ticket.assignments.some((a) => a.status === 'running')) continue;
      await submit({ type: 'Recover', ticket: ticket.id });
      recovered += 1;
    }
    if (recovered > 0) log.info('recovered tickets after a restart', { count: recovered });
  }

  // ── Lease lost: stop, don't write ────────────────────────────────────────────

  /** Another engine took over. Writes now fail (fencing); stop everything and say so. */
  async function onLeaseLost(held: Lease): Promise<void> {
    if (lease !== held || !started) return;
    started = false;
    lease = undefined;
    log.error('engine lease lost; stopping', { lease: leaseName, owner: leaseOwner });
    await emit([
      {
        type: 'health',
        component: 'engine',
        status: 'error',
        detail: `lease '${leaseName}' was taken over; this engine stopped`,
      },
    ]);
    for (const source of sources.values()) {
      try {
        await source.stop();
      } catch (error) {
        log.error('source failed to stop', { source: source.id, error: String(error) });
      }
    }
    await dispatcher?.stop();
    await runtimeSubscription?.dispose();
    resolveLost();
  }

  // ── Runtime events → commands ────────────────────────────────────────────────

  function onRuntimeEvent(event: RuntimeEvent): void {
    const ticket = ticketOfSession(event.session);
    if (!ticket) return;
    let command: Command | undefined;
    switch (event.type) {
      case 'turn.started':
        inTurn.add(event.session);
        command = { type: 'TurnStarted', ticket };
        break;
      case 'turn.ended':
        inTurn.delete(event.session);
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
        inTurn.delete(event.session);
        log.warn('runtime error', { session: event.session, message: event.message });
        command = {
          type: 'RuntimeError',
          ticket,
          transient: event.transient,
          message: event.message,
        };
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
    lost,

    disposition(trigger) {
      return store.transaction((tx) => tx.dispositions.get(trigger));
    },

    decisions(query) {
      return store.transaction((tx) => tx.decisions.list(query));
    },

    trigger(id) {
      return store.transaction((tx) => tx.triggers.get(id));
    },

    async start() {
      if (started || waitingForLease) throw new Error('already started');
      waitingForLease = new AbortController();
      try {
        lease = await store.acquireLease(leaseName, {
          owner: leaseOwner,
          ttlMs: leaseTtlMs,
          signal: waitingForLease.signal,
        });
      } finally {
        waitingForLease = undefined;
      }
      const held = lease;
      void held.lost.then(() => onLeaseLost(held));
      started = true;
      stopping = new AbortController();
      dispatcher = createDispatcher({
        store,
        clock,
        handlers: effectHandlers as Record<EffectKind, (e: StoredEffect) => Promise<void>>,
        onOutcome,
        log,
        ...options.effects,
      });
      runtimeSubscription = runtime.onEvent(onRuntimeEvent);
      await recoverTickets();
      for (const source of sources.values()) {
        await source.start({
          log,
          state: sourceState(store, source.id),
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
      if (waitingForLease) {
        waitingForLease.abort(new Error('stopped while waiting for the engine lease'));
        return;
      }
      if (!started) return;
      for (const source of sources.values()) await source.stop();
      await this.settle();
      stopping.abort(new Error('the engine is stopping'));
      await dispatcher?.stop();
      await runtimeSubscription?.dispose();
      started = false;
      await lease?.dispose();
      lease = undefined;
    },

    async settle() {
      for (;;) {
        await tail;
        if (started && dispatcher) await dispatcher.idle();
        if (queued === 0) return;
      }
    },
  };
}

/** A Source's `ctx.state`: the store's key-value table under `source/<id>/`. */
function sourceState(store: Store, id: SourceId): KeyValue {
  const prefix = `source/${id}/`;
  return {
    get: (key) => store.transaction((tx) => tx.kv.get(prefix + key)),
    set: (key, value) => store.transaction((tx) => tx.kv.set(prefix + key, value)),
    delete: (key) => store.transaction((tx) => tx.kv.delete(prefix + key)),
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

/**
 * A guard that records the calls it refuses in the ticket's tool call ledger, as `unavailable`:
 * the worker asked for a tool it doesn't have. Protocol tools are always available.
 */
function recordRefusals(guard: ToolGuard, ledger: ToolLedger, log: Logger): ToolGuard {
  return async (call) => {
    const verdict = await guard(call);
    if (!verdict.allow) {
      // Nothing runs either way; a refusal that can't be recorded is still a refusal.
      try {
        const n = await ledger.start(call.tool, call.args);
        const text = `Not allowed: ${verdict.reason}`;
        if (n !== undefined) await ledger.end(n, { outcome: 'unavailable', args: call.args, text });
      } catch (error) {
        log.error('refused tool call not recorded', { tool: call.tool, error: String(error) });
      }
    }
    return verdict;
  };
}

/** Why a workspace handle can't be used, or `undefined` when it can. */
function handleProblem(handle: WorkspaceHandle | undefined): string | undefined {
  if (typeof handle !== 'object' || handle === null) return 'not an object';
  if (typeof handle.id !== 'string' || handle.id === '') return 'id must be a non-empty string';
  if (handle.cwd !== undefined && typeof handle.cwd !== 'string') return 'cwd must be a string';
  if (typeof handle.describe !== 'string') return 'describe must be a string';
  if (typeof handle.env !== 'object' || handle.env === null) return 'env must be an object';
  return undefined;
}

/** Built-in runtime tools a playbook lists must be ones the runtime offers. */
function builtinToolProblems(playbooks: Playbook[], offered: string[]): string[] {
  return playbooks.flatMap((playbook) =>
    (Array.isArray(playbook.builtinTools) ? playbook.builtinTools : [])
      .filter((name) => !offered.includes(name))
      .map(
        (name) =>
          `playbook '${playbook.id}': builtinTools names '${name}', which the runtime doesn't offer (it offers: ${offered.length > 0 ? offered.join(', ') : 'none'})`,
      ),
  );
}

/** What the model sees from a tool, results and errors alike, with secrets redacted. */
function redactedBinding(binding: ToolBinding, redactor: Redactor): ToolBinding {
  return {
    ...binding,
    async invoke(args, call) {
      try {
        const result = await binding.invoke(args, call);
        const shown: ToolResult = { ...result, text: redactor.text(result.text) };
        if (result.data !== undefined) shown.data = redactor.deep(result.data);
        return shown;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(redactor.text(message));
      }
    },
  };
}

function redactSections(sections: PromptSection[], redactor: Redactor): PromptSection[] {
  return sections.map((s) => ({ ...s, text: redactor.text(s.text) }));
}

/** A Source reads with both `read` and `threadOf`, or with neither. */
function sourceReadProblems(sources: Source[]): string[] {
  return sources
    .filter((s) => (typeof s.read === 'function') !== (typeof s.threadOf === 'function'))
    .map((s) =>
      s.read
        ? `source '${s.id}': has read but no threadOf (a worker may read only refs of its Threads)`
        : `source '${s.id}': has threadOf but no read`,
    );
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
