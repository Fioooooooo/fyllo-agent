import type { ThreadRef, TriggerId } from '../domain/common.js';
import type { Ticket } from '../domain/ticket.js';
import { type ToolCall, toolCallId } from '../domain/tool-call.js';
import type { Thread, Trigger } from '../domain/trigger.js';
import type { ToolBinding } from '../spi/runtime.js';

// The `read` protocol tool (design 04, "Worker tools"): paged access to what cards and Inputs
// only preview. A worker reads only its own Ticket's world; anything else is "not found",
// the same as a missing item, so the answer doesn't reveal what exists.

/** Text pages, in characters. */
export const READ_TEXT_LIMIT = 8000;
export const READ_TEXT_MAX = 20_000;
/** Thread pages, in Triggers. */
export const READ_ITEMS_LIMIT = 20;
export const READ_ITEMS_MAX = 50;
const ITEM_PREVIEW_CHARS = 300;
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
}

export type ReadPage =
  | {
      resource: string;
      /** Characters: `text` is `[offset, offset + text.length)` of `total`. */
      offset: number;
      total: number;
      text: string;
      /** Offset of the next page, if there is more. */
      next?: number;
    }
  | {
      resource: string;
      /** Triggers in time order: `items` are `[offset, offset + items.length)` of `total`. */
      offset: number;
      total: number;
      items: ThreadItem[];
      next?: number;
    }
  | { resource: string; error: 'not_found' | 'invalid'; message: string };

export interface ThreadItem {
  id: TriggerId;
  at: Date;
  from: string;
  kind: string;
  text: string;
  /** Set when `text` is cut. */
  read?: string;
}

/** Resolves one `read` request within the worker's scope. */
export async function resolveRead(scope: ReadScope, request: ReadRequest): Promise<ReadPage> {
  const { ticket } = scope;
  const { resource } = request;
  const notFound = (): ReadPage => ({
    resource,
    error: 'not_found',
    message: `Nothing at '${resource}' for this ticket. Use a read pointer from your card or an Input.`,
  });

  const evidence = /^ticket\/([^/]+)\/evidence\/(.+)$/.exec(resource);
  if (evidence) {
    if (evidence[1] !== ticket.id) return notFound();
    const item = ticket.evidence.findLast((e) => e.name === evidence[2]);
    return item ? textPage(resource, item.value, request) : notFound();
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
    return textPage(resource, `${JSON.stringify(header, null, 2)}\n\n${text}${cut}`, request);
  }

  const own = /^ticket\/([^/]+)$/.exec(resource);
  if (own) {
    return own[1] === ticket.id
      ? textPage(resource, JSON.stringify(ticketSummary(ticket), null, 2), request)
      : notFound();
  }

  if (resource.startsWith('trigger/')) {
    const id = resource.slice('trigger/'.length) as TriggerId;
    const trigger = await scope.trigger(id);
    if (!trigger || !canSee(ticket, trigger)) return notFound();
    const { source: _source, receivedAt: _receivedAt, ...shown } = trigger;
    const header = JSON.stringify({ ...shown, text: undefined }, null, 2);
    return textPage(resource, `${header}\n\n${trigger.text}`, request);
  }

  if (resource.startsWith('thread/')) {
    const ref = resource.slice('thread/'.length) as ThreadRef;
    if (!ticket.threads.some((t) => t.thread === ref)) return notFound();
    const thread = await scope.thread(ref);
    if (!thread) return notFound();
    return threadPage(resource, thread, scope, request);
  }

  return {
    resource,
    error: 'invalid',
    message:
      "Unknown resource. Use 'ticket/<id>', 'ticket/<id>/evidence/<name>', 'ticket/<id>/tool/<n>', 'trigger/<id>' or 'thread/<ref>'.",
  };
}

/** The origin, any Trigger delivered as an Input, and any Trigger on one of its Threads. */
function canSee(ticket: Ticket, trigger: Trigger): boolean {
  if (trigger.id === ticket.origin) return true;
  if (ticket.inputs.some((i) => i.trigger === trigger.id)) return true;
  return trigger.threads.some((ref) => ticket.threads.some((t) => t.thread === ref));
}

function ticketSummary(ticket: Ticket) {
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
    threads: ticket.threads,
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

function textPage(resource: string, text: string, request: ReadRequest): ReadPage {
  const limit = clamp(request.limit ?? READ_TEXT_LIMIT, 1, READ_TEXT_MAX);
  const offset = clamp(request.offset ?? 0, 0, text.length);
  const page: ReadPage = {
    resource,
    offset,
    total: text.length,
    text: text.slice(offset, offset + limit),
  };
  if (offset + limit < text.length) page.next = offset + limit;
  return page;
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
      text: cut(trigger.text, ITEM_PREVIEW_CHARS),
    };
    if (trigger.text.length > ITEM_PREVIEW_CHARS) item.read = `trigger/${id}`;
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
      description:
        "A read pointer: 'ticket/<id>', 'ticket/<id>/evidence/<name>', 'ticket/<id>/tool/<n>', 'trigger/<id>' or 'thread/<ref>'.",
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

/** The `read` protocol tool for one ticket's worker. `scope` loads the current documents. */
export function readTool(
  scope: (run: (s: ReadScope) => Promise<ReadPage>) => Promise<ReadPage>,
): ToolBinding {
  return {
    name: 'read',
    description:
      'Read what your card, Inputs and tool results only preview: a whole Trigger, a Thread of messages, a piece of evidence, a whole tool result, or your Ticket. Pass a read pointer; long results come in pages (use `next` as the next offset).',
    inputSchema: readInputSchema,
    async invoke(args) {
      const request = parseReadRequest(args);
      const page =
        typeof request === 'string'
          ? ({ resource: '', error: 'invalid', message: request } as const)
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
