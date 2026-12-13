import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Actor, ThreadRef, TriggerInput } from '@fyllo-agent/core';
import type { OutboundMessage, SendResult, Source, SourceContext } from '@fyllo-agent/core/spi';

export interface CliSourceOptions {
  /** Source instance id. Default `cli`. */
  id?: string;
  /** Lines typed by the person. Each line becomes a `message` Trigger. Optional in tests. */
  input?: Readable;
  /** Where the agent's replies are written. */
  output?: Writable;
  /** Who is typing. Default `{ id: 'me', kind: 'human' }`. */
  actor?: Actor;
  /** Thread for lines without a `#topic` prefix. Default `main`. */
  thread?: string;
}

export interface CliSource extends Source {
  /** Hand a line to the framework as if it was typed, with optional overrides. */
  say(text: string, overrides?: Partial<TriggerInput>): Promise<'accepted' | 'duplicate'>;
  /** Every message the framework sent, in order. */
  readonly sent: OutboundMessage[];
}

/**
 * A Source for a terminal conversation: type a line, see replies.
 *
 * - Each line is a `message` Trigger from `actor`, addressed to the agent (`direct`).
 * - A line starting with `#topic ` goes to thread `<id>:topic` instead of the default thread.
 * - Replies are written to `output` as `[agent #topic] text`.
 */
export function cliSource(options: CliSourceOptions = {}): CliSource {
  const id = options.id ?? 'cli';
  const actor: Actor = options.actor ?? { id: 'me', kind: 'human' };
  const defaultThread = options.thread ?? 'main';
  const sent: OutboundMessage[] = [];
  let ctx: SourceContext | undefined;
  let lines = 0;
  let closeInput: (() => void) | undefined;

  function toTrigger(line: string, overrides: Partial<TriggerInput>): TriggerInput {
    lines += 1;
    const topic = /^#(\S+)\s+([\s\S]*)$/.exec(line);
    const thread = topic?.[1] ?? defaultThread;
    const text = topic?.[2] ?? line;
    return {
      id: `${id}:line-${lines}`,
      kind: 'message',
      threads: [`${id}:${thread}` as ThreadRef],
      actor,
      addressed: 'direct',
      text,
      at: new Date(),
      replyTo: [{ source: id, target: thread }],
      ...overrides,
    };
  }

  return {
    id,
    kind: 'cli',
    sent,

    async start(c) {
      ctx = c;
      if (options.input) {
        const rl = createInterface({ input: options.input });
        rl.on('line', (line) => {
          if (line.trim() === '') return;
          c.receive(toTrigger(line, {})).catch((error) =>
            c.log.error('cli: receive failed', { error: String(error) }),
          );
        });
        closeInput = () => rl.close();
      }
    },

    async stop() {
      closeInput?.();
      ctx = undefined;
    },

    async send(msg): Promise<SendResult> {
      if (!sent.some((m) => m.id === msg.id)) {
        sent.push(msg);
        options.output?.write(`[agent #${msg.to.target}] ${msg.text}\n`);
      }
      return { ok: true, messageId: msg.id };
    },

    say(text, overrides = {}) {
      if (!ctx) throw new Error('cli source is not started');
      return ctx.receive(toTrigger(text, overrides));
    },
  };
}
