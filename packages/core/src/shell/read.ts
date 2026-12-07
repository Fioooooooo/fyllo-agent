import type { SourceId, ThreadRef, TriggerId } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import { type ToolCall, toolCallId } from '../domain/tool-call.js';
import type { Thread, Trigger } from '../domain/trigger.js';
import type { Logger } from '../spi/logger.js';
import type { ToolBinding } from '../spi/runtime.js';
import type {
  PageRequest,
  ReadPage,
  ResourceItem,
  ResourcePage,
  Source,
  TextPage,
} from '../spi/source.js';

// The `read` protocol tool (design 04, "Worker tools"): paged access to what cards and Inputs
// only preview. A worker reads only its own Ticket's world; anything else is "not found",
// the same as a missing item, so the answer doesn't reveal what exists. Through a Source
// (`source/<id>/<ref>`), only refs that belong to one of the Ticket's Threads (design 02).

/** Text pages, in characters. */
export const READ_TEXT_LIMIT = 8000;
export const READ_TEXT_MAX = 20_000;
/** Thread pages, in Triggers. */
export const READ_ITEMS_LIMIT = 20;
export const READ_ITEMS_MAX = 50;
/** An item's text in a list page; the rest is behind its `read` pointer. */
export const READ_ITEM_PREVIEW_CHARS = 300;
/** Tool calls listed in `ticket/<id>`, the latest. */
const TOOL_CALLS_SHOWN = 20;

export interface ReadRequest {
  resource: string;
  offset?: number;
  limit?: number;
}

/** What `resolveRead` may look at: the worker's Ticket, and lookups by id. */
export interface ReadScope {
  ticket: Ticket;
  trigger(id: TriggerId): Promise<Trigger | undefined>;
  thread(ref: ThreadRef): Promise<Thread | undefined>;
  /** A full tool call record by `<ticketId>/<n>`. */
  toolCall(id: string): Promise<ToolCall | undefined>;
  /** `source/<id>/<key>` for a Thread whose Source has `read`. */
  sourcePointer?(thread: ThreadRef): string | undefined;
}

export type { ReadPage };

/** A Trigger in a Thread page. */
export interface ThreadItem extends ResourceItem {
  id: TriggerId;
  at: Date;
  from: string;
  kind: string;
}

const RESOURCES =
  "'ticket/<id>', 'ticket/<id>/evidence/<name>', 'ticket/<id>/tool/<n>', 'trigger/<id>', 'thread/<ref>' or 'source/<source id>/<ref>'";

function notFoundPage(resource: string): ReadPage {
  return {
    resource,
    error: 'not_found',
    message: `Nothing at '${resource}' for this ticket. Use a read pointer from your card or an Input.`,
  };
}

/** Resolves one `read` request within the worker's scope. */
export async function resolveRead(scope: ReadScope, request: ReadRequest): Promise<ReadPage> {
  const { ticket } = scope;
  const { resource } = request;
  const notFound = (): ReadPage => notFoundPage(resource);

  const evidence = /^ticket\/([^/]+)\/evidence\/(.+)$/.exec(resource);
  if (evidence) {
    if (evidence[1] !== ticket.id) return notFound();
    const item = ticket.evidence.findLast((e) => e.name === evidence[2]);
    return item ? textPageOf(resource, item.value, request) : notFound();
  }

  const tool = /^ticket\/([^/]+)\/tool\/(.+)$/.exec(resource);
  if (tool) {
    if (tool[1] !== ticket.id || !/^[1-9][0-9]*$/.test(tool[2] as string)) return notFound();
    const n = Number(tool[2]);
    const entry = ticket.toolCalls.find((e) => e.n === n);
    const record = entry && (await scope.toolCall(toolCallId(ticket.id, n)));
    if (!entry || !record) return notFound();
    const header = {
      n,
      tool: entry.tool,
      risk: entry.risk,
      outcome: entry.outcome,
      at: entry.at,
      durationMs: entry.durationMs,
      args: record.args,
      issues: record.issues,
      chars: entry.chars,
    };
    const text = record.text ?? '';
    const cut =
      entry.chars !== undefined && entry.chars > text.length
        ? `\n\n[The stored result ends here: ${text.length} of ${entry.chars} characters were kept.]`
        : '';
    return textPageOf(resource, `${JSON.stringify(header, null, 2)}\n\n${text}${cut}`, request);
  }

  const own = /^ticket\/([^/]+)$/.exec(resource);
  if (own) {
    return own[1] === ticket.id
      ? textPageOf(resource, JSON.stringify(ticketSummary(scope), null, 2), request)
      : notFound();
  }

  if (resource.startsWith('trigger/')) {
    const id = resource.slice('trigger/'.length) as TriggerId;
    const trigger = await scope.trigger(id);
    if (!trigger || !canSee(ticket, trigger)) return notFound();
    const { source: _source, receivedAt: _receivedAt, ...shown } = trigger;
    const header = JSON.stringify({ ...shown, text: undefined }, null, 2);
    return textPageOf(resource, `${header}\n\n${trigger.text}`, request);
  }

  if (resource.startsWith('thread/')) {
    const ref = resource.slice('thread/'.length) as ThreadRef;
    if (!ticket.threads.some((t) => t.thread === ref)) return notFound();
    const thread = await scope.thread(ref);
    if (!thread) return notFound();
    return threadPage(resource, thread, scope, request);
  }

  return { resource, error: 'invalid', message: `Unknown resource. Use ${RESOURCES}.` };
}

/** What a read through a Source needs: the Sources, and the reading Ticket's Threads now. */
export interface SourceReadScope {
  sources: ReadonlyMap<SourceId, Source>;
  threads(): Promise<ThreadRef[]>;
  /** Applied to the page before it is capped. */
  redact<T>(value: T): T;
  log: Logger;
}

/**
 * Resolves `source/<id>/<ref>`: `Source.read`, only for a ref whose `threadOf` is one of the
 * Ticket's Threads, else `not_found` without a request. The page is checked, redacted, then
 * capped. A Source that throws makes the answer `unavailable`. Runs outside any transaction.
 */
export async function resolveSourceRead(
  scope: SourceReadScope,
  request: ReadRequest,
  signal: AbortSignal,
): Promise<ReadPage> {
  const { resource } = request;
  const match = /^source\/([^/]+)\/(.+)$/s.exec(resource);
  if (!match) {
    return {
      resource,
      error: 'invalid',
      message: "A Source resource is 'source/<source id>/<ref>'.",
    };
  }
  const [, id, ref] = match as unknown as [string, SourceId, string];
  const source = scope.sources.get(id);
  if (!source?.read || !source.threadOf) return notFoundPage(resource);
  let thread: ThreadRef | undefined;
  try {
    thread = source.threadOf(ref);
  } catch (error) {
    scope.log.warn('Source.threadOf threw', { source: id, ref, error: errorMessage(error) });
    return notFoundPage(resource);
  }
  if (!thread || !(await scope.threads()).includes(thread)) return notFoundPage(resource);

  // Only counts reach the Source: a host tool's page isn't validated like the worker's.
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  const page: PageRequest = {};
  if (count(request.offset)) page.offset = request.offset;
  if (count(request.limit) && request.limit > 0) page.limit = request.limit;
  let result: unknown;
  try {
    result = await source.read(ref, page, { signal });
  } catch (error) {
    scope.log.warn('Source.read failed', { source: id, ref, error: errorMessage(error) });
    return {
      resource,
      error: 'unavailable',
      message: scope.redact(
        `The Source '${id}' could not be read: ${errorMessage(error)}. Try again later.`,
      ),
    };
  }
  if (result === null) return notFoundPage(resource);
  const checked = checkPage(result);
  if (typeof checked === 'string') {
    scope.log.warn('Source.read returned an invalid page', { source: id, ref, problem: checked });
    return {
      resource,
      error: 'unavailable',
      message: `The Source '${id}' returned an invalid page.`,
    };
  }
  return { resource, ...capPage(scope.redact(checked)) };
}

/** The page with known fields of the right type only, or what is wrong with it. */
function checkPage(value: unknown): ResourcePage | string {
  if (typeof value !== 'object' || value === null) return 'not an object';
  const v = value as Record<string, unknown>;
  const count = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (!count(v.offset) || !count(v.total)) return 'offset and total must be counts';
  if (v.next !== undefined && !count(v.next)) return 'next must be a count';
  const base = { offset: v.offset as number, total: v.total as number };
  const withNext = <P extends ResourcePage>(p: P): P =>
    v.next === undefined ? p : { ...p, next: v.next as number };
  if (typeof v.text === 'string') return withNext({ ...base, text: v.text });
  if (!Array.isArray(v.items)) return 'neither text nor items';
  const items: ResourceItem[] = [];
  for (const raw of v.items) {
    if (typeof raw !== 'object' || raw === null) return 'an item is not an object';
    const r = raw as Record<string, unknown>;
    if (typeof r.text !== 'string') return 'an item has no text';
    const item: ResourceItem = { text: r.text };
    for (const key of ['id', 'from', 'kind', 'read'] as const) {
      if (typeof r[key] === 'string') item[key] = r[key];
    }
    if (r.at instanceof Date && !Number.isNaN(r.at.getTime())) item.at = r.at;
    items.push(item);
  }
  return withNext({ ...base, items });
}

/** At most `READ_TEXT_MAX` characters or `READ_ITEMS_MAX` items, each item's text a preview. */
function capPage(page: ResourcePage): ResourcePage {
  if ('text' in page) {
    if (page.text.length <= READ_TEXT_MAX) return page;
    return { ...page, text: page.text.slice(0, READ_TEXT_MAX), next: page.offset + READ_TEXT_MAX };
  }
  const items = page.items
    .slice(0, READ_ITEMS_MAX)
    .map((item) => (isPreview(item.text) ? item : { ...item, text: itemPreview(item.text) }));
  if (page.items.length <= READ_ITEMS_MAX) return { ...page, items };
  return { ...page, items, next: page.offset + READ_ITEMS_MAX };
}

/**
 * An item's text for a list page: at most `READ_ITEM_PREVIEW_CHARS` characters, then
 * `… (<length> chars)` when cut. For `Source.read`; the framework leaves such a text as it is.
 */
export function itemPreview(text: string): string {
  return cut(text, READ_ITEM_PREVIEW_CHARS);
}

/** Short enough, or already cut by `itemPreview`. */
function isPreview(text: string): boolean {
  if (text.length <= READ_ITEM_PREVIEW_CHARS) return true;
  const m = /… \((\d+) chars\)$/.exec(text);
  return m !== null && m.index <= READ_ITEM_PREVIEW_CHARS && Number(m[1]) > m.index;
}

/**
 * A page of a whole text with `read`'s defaults: `READ_TEXT_LIMIT` characters from `offset`
 * (default 0), at most `READ_TEXT_MAX`. For `Source.read`.
 */
export function textPage(text: string, page: PageRequest = {}): TextPage {
  const limit = clamp(page.limit ?? READ_TEXT_LIMIT, 1, READ_TEXT_MAX);
  const offset = clamp(page.offset ?? 0, 0, text.length);
  const result: TextPage = { offset, total: text.length, text: text.slice(offset, offset + limit) };
  if (offset + limit < text.length) result.next = offset + limit;
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The origin, any Trigger delivered as an Input, and any Trigger on one of its Threads. */
function canSee(ticket: Ticket, trigger: Trigger): boolean {
  if (trigger.id === ticket.origin) return true;
  if (ticket.inputs.some((i) => i.trigger === trigger.id)) return true;
  return trigger.threads.some((ref) => ticket.threads.some((t) => t.thread === ref));
}

function ticketSummary(scope: ReadScope) {
  const { ticket } = scope;
  return {
    id: ticket.id,
    title: ticket.title,
    playbook: ticket.mandate.playbook,
    stage: ticket.stage,
    status: ticket.status,
    outcome: ticket.outcome,
    mandate: {
      strength: ticket.mandate.strength,
      actor: ticket.mandate.actor.name ?? ticket.mandate.actor.id,
    },
    origin: ticket.origin,
    threads: ticket.threads.map((t) => {
      const source = scope.sourcePointer?.(t.thread);
      return { ...t, read: `thread/${t.thread}`, ...(source ? { source } : {}) };
    }),
    reports: ticket.reports.map((r) => ({
      at: r.at,
      state: r.state,
      stage: r.stage ?? r.stageBefore,
      summary: r.summary,
      question: r.question,
    })),
    evidence: ticket.evidence.map((e) => ({
      name: e.name,
      kind: e.kind,
      chars: e.value.length,
      read: `ticket/${ticket.id}/evidence/${e.name}`,
    })),
    toolCalls: {
      total: ticket.toolCalls.length,
      latest: ticket.toolCalls.slice(-TOOL_CALLS_SHOWN).map((e) => ({
        n: e.n,
        tool: e.tool,
        outcome: e.outcome,
        read: `ticket/${ticket.id}/tool/${e.n}`,
      })),
    },
    messages: ticket.messages.map((m) => ({
      to: `${m.to.source}:${m.to.target}`,
      text: m.text,
      status: m.status,
    })),
  };
}

function textPageOf(resource: string, text: string, request: ReadRequest): ReadPage {
  return { resource, ...textPage(text, request) };
}

/** Without `offset`: the latest page, since the end of a conversation matters most. */
async function threadPage(
  resource: string,
  thread: Thread,
  scope: ReadScope,
  request: ReadRequest,
): Promise<ReadPage> {
  const total = thread.triggers.length;
  const limit = clamp(request.limit ?? READ_ITEMS_LIMIT, 1, READ_ITEMS_MAX);
  const offset = clamp(request.offset ?? Math.max(0, total - limit), 0, total);
  const items: ThreadItem[] = [];
  for (const id of thread.triggers.slice(offset, offset + limit)) {
    const trigger = await scope.trigger(id);
    if (!trigger) continue;
    const item: ThreadItem = {
      id,
      at: trigger.at,
      from: `${trigger.actor.name ?? trigger.actor.id} (${trigger.actor.kind})`,
      kind: trigger.kind,
      text: cut(trigger.text, READ_ITEM_PREVIEW_CHARS),
    };
    if (trigger.text.length > READ_ITEM_PREVIEW_CHARS) item.read = `trigger/${id}`;
    items.push(item);
  }
  const page: ReadPage = { resource, offset, total, items };
  if (offset + limit < total) page.next = offset + limit;
  return page;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
}

const readInputSchema = {
  type: 'object',
  properties: {
    resource: {
      type: 'string',
      description: `A read pointer: ${RESOURCES}.`,
    },
    offset: {
      type: 'integer',
      minimum: 0,
      description:
        'Where to start: a character for text, a message index for threads. Default: the start for text, the latest messages for threads.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: `Page size: characters for text (default ${READ_TEXT_LIMIT}, max ${READ_TEXT_MAX}), messages for threads (default ${READ_ITEMS_LIMIT}, max ${READ_ITEMS_MAX}).`,
    },
  },
  required: ['resource'],
  additionalProperties: false,
};

/**
 * The `read` protocol tool for one ticket's worker. `scope` loads the current documents;
 * `source` reads `source/<id>/<ref>` (outside the transaction, since it calls the Source).
 */
export function readTool(
  scope: (run: (s: ReadScope) => Promise<ReadPage>) => Promise<ReadPage>,
  source?: (request: ReadRequest, signal: AbortSignal) => Promise<ReadPage>,
): ToolBinding {
  return {
    name: 'read',
    description:
      "Read what your card, Inputs and tool results only preview: a whole Trigger, a Thread of messages, a piece of evidence, a whole tool result, your Ticket, or a Thread's object as its Source holds it now (a `source` pointer). Pass a read pointer; long results come in pages (use `next` as the next offset).",
    inputSchema: readInputSchema,
    async invoke(args, options) {
      const request = parseReadRequest(args);
      const page =
        typeof request === 'string'
          ? ({ resource: '', error: 'invalid', message: request } as const)
          : request.resource.startsWith('source/')
            ? source
              ? await source(request, options?.signal ?? new AbortController().signal)
              : notFoundPage(request.resource)
            : await scope((s) => resolveRead(s, request));
      return { text: JSON.stringify(page, null, 2), data: page };
    },
  };
}

function parseReadRequest(args: unknown): ReadRequest | string {
  if (typeof args !== 'object' || args === null) return 'read takes { resource, offset?, limit? }';
  const { resource, offset, limit } = args as Record<string, unknown>;
  if (typeof resource !== 'string' || resource === '') return 'resource must be a non-empty string';
  const request: ReadRequest = { resource };
  for (const [name, value] of [
    ['offset', offset],
    ['limit', limit],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      return `${name} must be a non-negative integer`;
    }
    request[name] = value;
  }
  return request;
}
