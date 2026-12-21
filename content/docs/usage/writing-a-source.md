# Writing a Source

Use a Source when an external system produces events or receives replies. For GitHub issues use [the packaged Source](connecting-github.md). For chat, map each message to a Trigger, keep the conversation id as its Thread, and send replies to that conversation.

## Map incoming and outgoing messages

This adapter accepts direct messages from an existing chat integration. Pass it the integration's subscription function and a sender that deduplicates on `message.id`. Authenticate incoming events in the integration before calling the handler. The sender must use the external system's durable idempotency mechanism, not a process-local set.

```ts
// sources/chat.ts
import type { Actor } from '@fyllo-agent/core';
import type { Source } from '@fyllo-agent/core/spi';

export interface DirectMessage {
  id: string;            // stable across retries, unique within this Source
  conversation: string;
  actor: Actor;
  text: string;
  at: Date;
}

export function chatSource(
  botId: string,
  subscribe: (handle: (event: DirectMessage) => Promise<void>) => () => Promise<void>,
  send: Source['send'],
): Source {
  let unsubscribe: (() => Promise<void>) | undefined;
  return {
    id: 'chat',
    kind: 'chat',
    async start(ctx) {
      unsubscribe = subscribe(async (event) => {
        if (event.actor.id === botId) return;
        await ctx.receive({
          id: `chat:${event.id}`,
          kind: 'message',
          threads: [`chat:${event.conversation}`],
          actor: event.actor,
          addressed: 'direct',
          text: event.text,
          at: event.at,
          replyTo: [{ source: 'chat', target: event.conversation }],
        });
      });
    },
    async stop() {
      await unsubscribe?.();
    },
    send,
  };
}
```

Use `threads` for conversations the event belongs to, and `links` for related conversations. For example, `threads: ['chat:issue']` and `links: ['chat:review']` deliver this event only on the issue. A Worker can call [`follow_thread`](reference/core/worker.md#protocol-tools) with `{ thread: 'chat:review' }` to receive future review events. This does not start a new poller: your Source must emit those events through `ctx.receive`. Only link Threads of this Source that the Worker may read, including their history and Source resources. Do not turn arbitrary references in untrusted message text into links.

The subscription should acknowledge delivery only after the handler resolves. Both `accepted` and `duplicate` mean the Source can acknowledge the event. Neither says a Ticket started. For polling, save the next cursor with `ctx.state.set` only after all events up to it have been received. Restore it with `ctx.state.get` on restart.

## Wire it into the engine

Pass the Source in `sources`. The key in `allowlistGate` is the instance id (`chat`), not the implementation name. The adapter passes the real Actor through; it does not decide who may start work. Map `message.to.target` to the conversation when sending a reply.

The following test supplies the subscription and sender without opening a network connection. It uses [the echo Playbook from testing](reference/testing.md#echoplaybook).

```ts
// chat.test.ts
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import { echoPlaybook, fakeRuntime, memoryStore } from '@fyllo-agent/testing';
import { expect, test } from 'vitest';
import { chatSource, type DirectMessage } from './sources/chat.js';

test('a redelivered direct message starts only one Ticket', async () => {
  let deliver!: (event: DirectMessage) => Promise<void>;
  const chat = chatSource('bot', (handle) => {
    deliver = handle;
    return async () => {};
  }, async (message) => ({ ok: true, messageId: message.id }));
  const store = memoryStore();
  const runtime = fakeRuntime({ scripts: [[[{ text: 'Received' }]]] });
  const fyllo = createFramework({
    sources: [chat], store, playbooks: [echoPlaybook],
    gate: allowlistGate({ chat: { humans: ['alice'] } }),
    runtime,
  });
  await fyllo.start();
  try {
    const event = {
      id: '42', conversation: '7', actor: { id: 'alice', kind: 'human' as const },
      text: '!echo hello', at: new Date(),
    };
    await deliver(event);
    await deliver(event);
    await fyllo.settle();
    await runtime.settle();
    expect(store.snapshot().tickets).toHaveLength(1);
    expect((await fyllo.disposition('chat:42'))?.decision?.kind).toBe('accept');
  } finally {
    await fyllo.stop();
    await store.close();
  }
});
```

Run `pnpm exec vitest run chat.test.ts` with the [test dependencies](getting-started.md#1-install). Also test your real transport's retry behavior: two sends with the same id must produce one external message. For optional scoped reads, error results and page limits, see the [Source contract](reference/core/source.md).
