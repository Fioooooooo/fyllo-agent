import type { Command } from '../core/commands.js';
import { decide } from '../core/decide.js';
import { type EffectKind, ticketOfEffect } from '../core/effects.js';
import type { CoreConfig, Transition } from '../core/state.js';
import { DEFAULT_ACTIONS } from '../domain/actions.js';
import type { Disposable, SourceId, ThreadRef, TicketId, TriggerId } from '../domain/common.js';
import type { DispositionRecord, DomainEvent } from '../domain/events.js';
import type { Gate } from '../domain/gate.js';
import type { Playbook } from '../domain/playbook.js';
import { type Decision, type Ticket, ticketInfo } from '../domain/ticket.js';
import type { Trigger } from '../domain/trigger.js';
import { errorMessage, Later, PermanentError, TransientError } from '../spi/errors.js';
import { type Logger, silentLogger } from '../spi/logger.js';
import type { Observer } from '../spi/observer.js';
import type {
  AgentMessage,
  AgentRuntime,
  ModelRef,
  PromptSection,
  RuntimeEvent,
  SessionHandle,
  SessionSpec,
  ToolBinding,
  ToolGuard,
  ToolResult,
} from '../spi/runtime.js';
import type { Source } from '../spi/source.js';
import type { DecisionQuery, KeyValue, Lease, Store, StoredEffect } from '../spi/store.js';
import type { ToolDefinition } from '../spi/tools.js';
import type { WorkspaceHandle, WorkspaceProvider } from '../spi/workspace.js';
import { createDispatcher, type Dispatcher, type EffectOutcome } from './dispatcher.js';
import { ulid } from './ids.js';
import { loadState } from './load.js';
import { assignmentCard, inputMessage, workerContext, workerSystem } from './prompt.js';
import { ackTool, handbackTool, reportTool, subscriptionTool } from './protocol.js';
import { type ReadRequest, readTool, resolveSourceRead, type SourceReadScope } from './read.js';
import { createRedactor, type Redactor, secretsFor } from './redact.js';
import { candidateCard, routerSystem, routeTool } from './router.js';
import { bindTool, launchTools, resolveTools, type ToolLedger } from './tools.js';

export interface FrameworkOptions {
  store: Store;
  /** Limit concurrent Workers, from workspace preparation through turn end. Default: unlimited. */
  scheduler?: { slots: number };
  runtime: AgentRuntime;
  sources: Source[];
  gate: Gate;
  playbooks: Playbook[];
  /**
   * Host tools a Playbook can name in `Playbook.tools`. Registering a tool gives it to no Worker.
   * Checked in `createFramework`: duplicate names, and that every input converts to JSON Schema.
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
   * Where host tools get credentials (`ToolContext.secrets`): names and values, e.g. from
   * environment variables. Every value is redacted from what the model sees, from stored tool
   * results and from outgoing messages.
   */
  secrets?: Record<string, string>;
  /** Model per role. Omitted: the runtime's default. */
  roles?: { router?: { model?: ModelRef }; worker?: { model?: ModelRef } };
  /** Application parts of the agents' system prompts (design 04, "Prompt assembly"). */
  prompt?: {
    /**
     * The team section: Markdown, shown after the framework's base section and before the
     * Router's catalog or Worker's playbook. Communication style, scope, delivery requirements.
     */
    team?: string;
  };
  observers?: Observer[];
  log?: Logger;
  /** Defaults to the system clock. Tests pass a fixed or manual clock. */
  clock?: () => Date;
  /** Defaults to ULIDs. Tests pass a counter. */
  newId?: () => string;
  /** Effect retries (design 04, "Durability"). */
  effects?: {
    /** Transient failures retry after `min(maxMs, baseMs · 2^attempts)`. Default 1 s, 5 min. */
    backoff?: { baseMs: number; maxMs: number };
  };
  /** The engine lease (design 02, "the lease"): one active engine per store. */
  lease?: {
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
   * Resolves once no command is queued and no effect can run now. Runtime turns that are still
   * running can submit more commands afterwards; see `@fyllo-agent/testing` for a harness
   * that waits for both.
   */
  settle(): Promise<void>;
}

/**
 * Assembles a Fyllo engine: one active engine per store (the lease); one command queue;
 * effects run after commit, concurrently per `orderKey`, with retries and backoff; open
 * tickets recover on start.
 */
export function createFramework(options: FrameworkOptions): Framework {
  const hostTools = resolveTools({
    tools: options.tools ?? [],
    playbooks: options.playbooks,
    workspaces: options.workspaces ?? [],
  });

  const { store, runtime } = options;
  const config: CoreConfig = {
    gate: options.gate,
    scan: (text) => redactor.scan(text),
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
  const stalls = new Map<string, { ms: number; timer?: ReturnType<typeof setTimeout> }>();
  let routerKey = 'router:1';
  let routing: TriggerId | undefined;
  let routerState: 'open' | 'failed' | 'closed' = 'closed';
  async function closeRouter() {
    routing = undefined;
    if (routerState === 'closed') return;
    const key = routerKey;
    const active = routerState === 'open';
    routerState = 'closed';
    routerKey = `router:${newId()}`;
    if (active) await runtime.interrupt({ key });
    await runtime.close({ key });
  }
  async function clearSessions() {
    for (const stall of stalls.values()) clearTimeout(stall.timer);
    stalls.clear();
    await closeRouter();
  }

  // Without input.consumed, only successful sends belong to the turn that ends.
  const deliveries = new Map<string, { ids: string[]; ended: boolean }>();
  /** Aborts workspace preparation when the engine stops. */
  let stopping = new AbortController();
  const observers = options.observers ?? [];
  const log = options.log ?? silentLogger;
  const redactor = createRedactor(log);
  const secrets = secretsFor(options.secrets, redactor);
  const clock = options.clock ?? (() => new Date());
  const newId = options.newId ?? (() => ulid(clock().getTime()));
  const workerModel = options.roles?.worker?.model;
  const promptOptions = options.prompt?.team ? { team: options.prompt.team } : {};
  const leaseName = 'engine';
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

  async function sendWorker(
    ticket: TicketId,
    session: SessionHandle,
    message: AgentMessage,
    mode: 'steer' | 'queue',
  ) {
    // A synchronous turn.ended may release this slot before send resolves.
    const track = !runtime.capabilities.inputConsumed && !message.id.startsWith('card:');
    const turn = deliveries.get(session.key) ?? { ids: [], ended: false };
    if (track) deliveries.set(session.key, turn);
    const acquired = dispatcher?.hold(ticket);
    try {
      await runtime.send(session, message, mode);
    } catch (error) {
      // A failed steer must not release the current turn's slot.
      if (acquired) dispatcher?.release(ticket);
      throw error;
    }
    if (track) {
      // A synchronous turn.ended can precede send resolving.
      if (turn.ended) await submit({ type: 'InputConsumed', ticket, input: message.id });
      else turn.ids.push(message.id);
    }
  }

  type Handler<K extends EffectKind> = (e: Extract<StoredEffect, { kind: K }>) => Promise<void>;
  const effectHandlers: { [K in EffectKind]: Handler<K> } = {
    async launch({ payload }) {
      const { ticket, origin, followUp } = await store.transaction(async (tx) => {
        const ticket = await tx.tickets.get(payload.ticket);
        const origin = ticket && (await tx.triggers.get(ticket.origin));
        const resume = ticket?.assignments.at(-1)?.resumeInput;
        const trigger = resume && ticket?.inputs.find((i) => i.id === resume)?.trigger;
        const followUp = trigger ? await tx.triggers.get(trigger) : undefined;
        return { ticket, origin, followUp };
      });
      const assignment = ticket?.assignments.find((a) => a.id === payload.assignment);
      if (ticket?.status !== 'open' || !assignment || assignment.status === 'ended') return;
      const card = {
        id: assignment.resumeInput ?? `card:${assignment.id}`,
        text: redactor.text(
          assignmentCard(
            redactor.deep(ticket),
            redactor.deep(origin),
            sourcePointer,
            redactor.deep(followUp),
          ),
        ),
      };
      // A failed card send leaves the session open and the Assignment running.
      if (assignment.status === 'running') {
        await sendWorker(ticket.id, { key: assignment.session }, card, 'queue');
        return;
      }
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
        subscriptionTool('follow_thread', async (thread) => {
          const t = await submit({ type: 'ThreadFollowed', ticket: ticket.id, thread });
          return t.reply;
        }),
        subscriptionTool('unfollow_thread', async (thread) => {
          const t = await submit({ type: 'ThreadUnfollowed', ticket: ticket.id, thread });
          return t.reply;
        }),
        ...launchTools(hostTools, playbook, ticket.workspace?.kind).map((tool) =>
          bindTool(tool, {
            ticketId: ticket.id,
            ledger,
            async ticket() {
              const current = await store.transaction((tx) => tx.tickets.get(ticket.id));
              return ticketInfo(current ?? ticket);
            },
            // Guardrails follow the current playbook, also for tickets of an older version.
            actions: () =>
              (config.playbooks.get(playbook.id) ?? playbook).actions ?? DEFAULT_ACTIONS,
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
        context: async () => {
          // A runtime can immediately start a queued turn, before TurnEnded commits or
          // close_session reaches it. Never issue a request after the Ticket hit its limit.
          if (playbook.limits) await tail;
          const current = await store.transaction((tx) => tx.tickets.get(ticket.id));
          const limit = current?.assignments.at(-1)?.limit;
          if (limit) throw new PermanentError(`worker reached ${limit}`);
          return redactSections(workerContext(playbook, redactor.deep(current)), redactor);
        },
        tools,
        guard: recordRefusals(allowOnly(tools.map((t) => t.name)), ledger, log),
      };
      if (workspace) spec.workspace = workspace;
      if (workerModel) spec.model = workerModel;
      const session = await runtime.openSession(spec);
      const ms = playbook.limits?.stallMs;
      if (ms !== undefined) stalls.set(session.key, { ms });
      // Record the start before the card goes out, so the turn's events find a running assignment.
      const { reply } = await submit({
        type: 'AssignmentStarted',
        ticket: ticket.id,
        assignment: assignment.id,
      });
      if (reply?.type !== 'ignored') await sendWorker(ticket.id, session, card, 'queue');
    },

    async prepare_workspace({ payload }) {
      const ticket = await store.transaction((tx) => tx.tickets.get(payload.ticket));
      if (ticket?.status !== 'open' || !ticket.workspace) return;
      await prepareWorkspace(ticket);
      dispatcher?.hold(ticket.id);
    },

    async release_workspace({ payload }) {
      const ticket = await store.transaction((tx) => tx.tickets.get(payload.ticket));
      if (!ticket || ticket.workspace?.released) return;
      // Never under a running turn: the turn's end queues the release again.
      if (ticket.assignments.some((a) => inTurn.has(a.session))) {
        throw new Later("the worker's last turn still runs", { retryAfterMs: 1000 });
      }
      await workspaceProvider(payload.kind).release(ticketInfo(ticket), payload.mode);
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
      await sendWorker(
        ticket.id,
        { key: assignment.session },
        {
          id: input.id,
          text: redactor.text(inputMessage(redactor.deep(input), redactor.deep(trigger))),
        },
        payload.mode,
      );
    },

    async send_message({ payload: { message, redactions = 0 } }) {
      const source = sources.get(message.to.source);
      if (!source) throw new PermanentError(`no source '${message.to.source}'`);
      const { text, matches } = redactor.scan(message.text);
      if (matches + redactions > 0) {
        log.warn('secrets redacted from an outgoing message', {
          message: message.id,
          ticket: message.ticket,
          matches: matches + redactions,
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
      if (!payload.interrupt && inTurn.has(payload.session)) {
        throw new Later("the worker's last turn still runs", { retryAfterMs: 1000 });
      }
      clearTimeout(stalls.get(payload.session)?.timer);
      stalls.delete(payload.session);
      if (payload.interrupt) await runtime.interrupt({ key: payload.session });
      await runtime.close({ key: payload.session });
      if (payload.interrupt) {
        inTurn.delete(payload.session);
        dispatcher?.release(payload.ticket);
      }
    },

    async router_relay({ payload: { thread, delivery } }) {
      if (delivery || routerState === 'failed') await closeRouter();
      if (delivery) {
        if (
          delivery.attempt >= 2 ||
          !(await store.transaction((tx) => tx.dispositions.get(delivery.trigger)))?.routing
        ) {
          await submit({
            type: 'RouterFinished',
            trigger: delivery.trigger,
            reason: 'router timed out',
          });
          return;
        }
      }
      const card = await store.transaction((tx) =>
        candidateCard(tx, thread, config.playbooks, redactor),
      );
      if (!card) return;
      const key = routerKey;
      const attempt = (delivery?.attempt ?? 0) + 1;
      try {
        if (routerState === 'closed') {
          const tool = routeTool(
            () => (key === routerKey ? routing : undefined),
            async (cmd) => {
              const { reply } = await submit(cmd);
              return reply?.type === 'ignored'
                ? { isError: true, text: reply.reason }
                : { text: 'Decision recorded.' };
            },
          );
          const model = options.roles?.router?.model;
          await runtime.openSession({
            key,
            role: 'router',
            ...(model ? { model } : {}),
            system: redactSections(routerSystem(options.playbooks, options.prompt?.team), redactor),
            context: async () => [],
            tools: [redactedBinding(tool, redactor)],
            guard: allowOnly(['route']),
          });
          routerState = 'open';
        }
        routing = card.id;
        await submit({ type: 'RouterDelivered', trigger: card.id, attempt });
        await runtime.send(
          { key },
          { id: `candidate:${card.id}:${attempt}`, text: card.text },
          'queue',
        );
      } catch (error) {
        await closeRouter();
        await submit({
          type: 'RouterFinished',
          trigger: card.id,
          reason: `router failed: ${errorMessage(error)}`,
        });
      }
    },
  };

  function workspaceProvider(kind: string): WorkspaceProvider {
    const provider = workspaces.get(kind);
    if (!provider) throw new PermanentError(`no workspace provider of kind '${kind}'`);
    return provider;
  }

  /**
   * Prepares the ticket's workspace (idempotent per ticket) and records it on the ticket when
   * it is new or changed.
   */
  async function prepareWorkspace(ticket: Ticket): Promise<WorkspaceHandle> {
    const provider = workspaceProvider(ticket.workspace?.kind as string);
    const handle = await provider.prepare(ticketInfo(ticket), stopping.signal);
    const recorded = ticket.workspace;
    if (
      recorded?.released ||
      !recorded?.preparedAt ||
      recorded.id !== handle.id ||
      recorded.cwd !== handle.cwd
    ) {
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
    await clearSessions();
    resolveLost();
  }

  // ── Runtime events → commands ────────────────────────────────────────────────

  function onRuntimeEvent(event: RuntimeEvent): void {
    const ticket = ticketOfSession(event.session);
    if (!ticket && event.session !== routerKey) return;
    if (!ticket) {
      if (routing && (event.type === 'turn.ended' || event.type === 'error')) {
        const trigger = routing;
        routing = undefined;
        if (event.type === 'error') routerState = 'failed';
        submitEvent({
          type: 'RouterFinished',
          trigger,
          reason: event.type === 'error' ? event.message : 'router ended without a decision',
        });
      }
      return;
    }
    const stall = stalls.get(event.session);
    if (stall) {
      clearTimeout(stall.timer);
      if (
        event.type === 'turn.started' ||
        (inTurn.has(event.session) && event.type !== 'turn.ended' && event.type !== 'error')
      ) {
        stall.timer = setTimeout(() => submitEvent({ type: 'TurnStalled', ticket }), stall.ms);
        stall.timer.unref?.();
      }
    }
    let command: Command | undefined;
    switch (event.type) {
      case 'turn.started':
        inTurn.add(event.session);
        dispatcher?.hold(ticket);
        command = { type: 'TurnStarted', ticket };
        break;
      case 'turn.ended': {
        inTurn.delete(event.session);
        dispatcher?.release(ticket);
        const turn = deliveries.get(event.session);
        if (turn) {
          deliveries.delete(event.session);
          turn.ended = true;
          for (const input of turn.ids) submitEvent({ type: 'InputConsumed', ticket, input });
        }
        command = { type: 'TurnEnded', ticket, consumeDelivered: false };
        if (event.lastText !== undefined) command.lastText = event.lastText;
        break;
      }
      case 'input.consumed':
        if (!event.messageId.startsWith('card:')) {
          command = { type: 'InputConsumed', ticket, input: event.messageId };
        }
        break;
      case 'error':
        deliveries.delete(event.session);
        inTurn.delete(event.session);
        dispatcher?.release(ticket);
        log.warn('runtime error', { session: event.session, message: event.message });
        command = {
          type: 'RuntimeError',
          ticket,
          transient: event.transient,
          message: event.message,
        };
        break;
    }
    if (command) submitEvent(command);
  }

  function submitEvent(command: Command): void {
    submit(command).catch((error) =>
      log.error('command failed', { command: command.type, error: String(error) }),
    );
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
        ...options.scheduler,
        handlers: effectHandlers as Record<EffectKind, (e: StoredEffect) => Promise<void>>,
        onOutcome,
        log,
        ...options.effects,
      });
      runtimeSubscription = runtime.onEvent(onRuntimeEvent);
      deliveries.clear();
      await recoverTickets();
      for (const source of sources.values()) {
        await source.start({
          log,
          state: sourceState(store, source.id),
          async receive(trigger) {
            const { reply } = await submit({ type: 'Receive', source: source.id, trigger });
            return (reply as Extract<typeof reply, { type: 'receive' }>).result;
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
      await clearSessions();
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
        throw new Error(redactor.text(errorMessage(error)));
      }
    },
  };
}

function redactSections(sections: PromptSection[], redactor: Redactor): PromptSection[] {
  return sections.map((s) => ({ ...s, text: redactor.text(s.text) }));
}
