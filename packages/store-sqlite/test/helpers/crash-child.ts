// A Fyllo engine in its own process, for crash.test.ts. Run from the repo root:
//
//   node --import ./scripts/source-hooks.mjs crash-child.ts <db> <phase> <outbox file>
//
// Phase `crash`: the person writes "!echo hello"; the worker reports the echo and then stays
//   in its turn. Prints SENT once the Source has the message; the parent kills the process.
// Phase `recover`: a new engine on the same database. The worker repeats the same report (as a
//   model might) and finishes. Prints the Inputs of the recovered turn as JSON, then exits.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { allowlistGate, createFramework } from '@fyllo-agent/core';
import type { OutboundMessage, Source, SourceContext } from '@fyllo-agent/core/spi';
import { echoPlaybook, fakeRuntime, type Step, type Turn } from '@fyllo-agent/testing';
import { sqliteStore } from '../../src/sqlite-store.js';

const [db, phase, outbox] = process.argv.slice(2) as [string, 'crash' | 'recover', string];

/** Appends each message to a file, once per id: the file survives the kill. */
function fileSource(): Source & { ctx?: SourceContext } {
  const delivered = () =>
    existsSync(outbox)
      ? readFileSync(outbox, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line).id as string)
      : [];
  return {
    id: 'cli',
    kind: 'file',
    async start(ctx) {
      this.ctx = ctx;
    },
    async stop() {},
    async send(msg: OutboundMessage) {
      if (!delivered().includes(msg.id)) {
        appendFileSync(outbox, `${JSON.stringify({ id: msg.id, text: msg.text })}\n`);
      }
      if (phase === 'crash') process.stdout.write('SENT\n');
      return { ok: true, messageId: msg.id };
    },
  };
}

const echo: Step = {
  tool: 'report',
  args: {
    state: 'ready',
    stage: 'echoed',
    summary: 'Echoed hello',
    message: 'hello',
    evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
  },
};
const recovered: Turn = (view) => {
  process.stdout.write(`INPUTS ${JSON.stringify(view.messages.map((m) => JSON.parse(m.text)))}\n`);
  return [echo, { tool: 'report', args: { state: 'progress', stage: 'done', summary: 'Done' } }];
};

const store = sqliteStore({ path: db });
const source = fileSource();
const runtime = fakeRuntime({
  scripts: [phase === 'crash' ? [[echo, { until: new Promise(() => {}) }]] : [recovered]],
});
const fyllo = createFramework({
  store,
  runtime,
  sources: [source],
  gate: allowlistGate({ cli: { humans: ['me'] } }),
  playbooks: [echoPlaybook],
  lease: { ttlMs: 300 },
});
await fyllo.start();

if (phase === 'crash') {
  // An explicit Trigger id: a line counter would start again at 1 in the next process.
  await source.ctx?.receive({
    id: 'cli:hello',
    kind: 'message',
    threads: ['cli:main'],
    actor: { id: 'me', kind: 'human' },
    addressed: 'direct',
    text: '!echo hello',
    at: new Date(),
    replyTo: [{ source: 'cli', target: 'main' }],
  });
  // Stays up until killed: the lease renews and the turn never ends.
} else {
  for (let i = 0; i < 500; i++) {
    await fyllo.settle();
    await runtime.settle();
    if ((await store.transaction((tx) => tx.tickets.listOpen())).length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await fyllo.stop();
  await store.close();
  process.stdout.write('DONE\n');
}
