# Source

[Core reference](../core.md) · `@fyllo-agent/core/spi`

[Write a Source](../../writing-a-source.md) for your system. See [TriggerInput](domain.md#triggerinput) for the event shape.

## Interface

```ts
interface Source {
  readonly id: SourceId;      // instance id; Trigger ids and thread refs start with '<id>:'
  readonly kind: string;      // implementation name, e.g. 'github'
  start(ctx: SourceContext): Promise<void>;
  stop(): Promise<void>;
  send(msg: OutboundMessage): Promise<SendResult>;   // must be idempotent on msg.id
  // Optional, together: what workers read as 'source/<id>/<ref>'
  read?(ref: ResourceRef, page: PageRequest, options: { signal: AbortSignal }): Promise<ResourcePage | null>;
  threadOf?(ref: ResourceRef): ThreadRef | undefined;   // no I/O
}

interface SourceContext {
  receive(trigger: TriggerInput): Promise<'accepted' | 'duplicate'>;
  state: KeyValue;   // durable values for this Source instance (cursors); see below
  log: Logger;
}
interface KeyValue {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;   // JSON values and Dates only
  delete(key: string): Promise<void>;
}

interface OutboundMessage { id: string; to: ChannelAddress; text: string; ticket?: TicketId; format?: 'plain' | 'markdown' }
type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; retry: boolean; gone?: boolean; reason: string };

type ResourceRef = string;                            // yours, e.g. 'room-1' or 'room-1/msg-9'
interface PageRequest { offset?: number; limit?: number }   // as the worker asked
type ResourcePage = TextPage | ItemsPage;
interface TextPage { offset: number; total: number; text: string; next?: number }
interface ItemsPage { offset: number; total: number; items: ResourceItem[]; next?: number }
interface ResourceItem { id?: string; at?: Date; from?: string; kind?: string; text: string; read?: string }
type ReadPage =                                       // what `read` answers, with the resource
  | ({ resource: string } & ResourcePage)
  | { resource: string; error: 'not_found' | 'invalid' | 'unavailable'; message: string };
```

Rules:

1. Give every event a stable id that survives redelivery and refetching, prefixed with your Source id: `chat:msg-123`.
2. Put every Trigger on at least one Thread of your own (`chat:room-1`). The first is primary.
3. Drop events your agent's own identity authored.
4. Never decide authority: report the actor faithfully; the Gate decides.
5. Put routing-relevant facts in `data` so playbooks can match without an LLM.
6. Return `{ ok: false, retry: true }` for temporary send failures and `retry: false` for permanent ones. Set `gone: true` when the destination no longer exists (deleted, archived, locked); it is never retried.
7. Keep what you need across restarts, such as a polling cursor, in `ctx.state`. It is stored in the Store under your Source's id, so two Source instances never see each other's keys, and a standby engine that takes over continues from the same cursor. Each call is its own transaction.
8. Make `send` idempotent on `msg.id`. The framework may call `send` again with the same message after a crash between your `send` returning and the framework recording it. If your system has no idempotency key, look for the message before posting, e.g. a hidden marker containing `msg.id` in the comment body. Then a message is never posted twice, even across a crash.
9. If workers should read your system's content, implement `read` and `threadOf` together (with only one, workers can't read). See below.

**Reading through a Source.** A worker reads `source/<sourceId>/<ref>` with its `read` tool, and a host tool with `ctx.sources.read(resource, page?)`. Both are limited to the ticket's own world, like every other `read`:

- `threadOf(ref)` says which Thread a ref belongs to, from the ref alone, with no request. The framework calls `read` only when that Thread is one of the ticket's threads (owned, or followed for context). Any other ref returns `not_found` and never reaches your Source.
- The ref equal to a Thread's key (the thread ref without `<sourceId>:`) must name that Thread's own object: for thread `chat:room-1`, ref `room-1` is the room. The framework puts that pointer in the card and in `ticket/<id>`.
- Return `null` when the ref names nothing, and also when the object exists but isn't part of that Thread (a message id from another room). The framework answers `not_found`.
- Apply `read`'s defaults: 8,000 characters from `offset` for text, with `textPage(text, page)` doing it for a whole text; the latest `READ_ITEMS_LIMIT` (20) items when there is no `offset`, at most `READ_ITEMS_MAX` (50). Cut an item's `text` with `itemPreview(text)` (300 characters, then `… (<length> chars)`) and give it a full `read` pointer (`source/<sourceId>/<ref>`) to the whole item.
- Throw on failures (network, rate limit). The worker gets `{ error: 'unavailable', message }` and can try later; its turn goes on. Pass `options.signal` to your requests: it aborts when the turn is interrupted.
- The framework redacts the page, then caps it at 20,000 characters, 50 items and 300 characters per item (a text `itemPreview` cut is kept as it is). `offset`, `total` and `next` stay your numbers.

```ts
import type { ThreadRef } from '@fyllo-agent/core';
import { textPage, type ResourcePage, type Source } from '@fyllo-agent/core/spi';

// Inside your Source object: refs are '<room>' (the room's topic now) and '<room>/<message id>'.
const reading: Pick<Source, 'read' | 'threadOf'> = {
  threadOf: (ref) => (/^[\w-]+(\/[\w-]+)?$/.test(ref) ? (`chat:${ref.split('/')[0]}` as ThreadRef) : undefined),
  async read(ref, page, { signal }): Promise<ResourcePage | null> {
    const [room, message] = ref.split('/');
    if (!message) return textPage(await api.topic(room, { signal }), page);
    const found = await api.message(message, { signal });
    if (!found || found.room !== room) return null;   // not part of this Thread
    return textPage(`${found.author}: ${found.text}`, page);
  },
};
```
