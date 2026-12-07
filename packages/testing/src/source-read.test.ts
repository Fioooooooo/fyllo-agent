// Reading through a Source end to end (design 02, v0.25): the card's `source` pointer, the
// worker's scope, a host tool's `ToolContext.sources`, redaction, and the startup check.
import {
  allowlistGate,
  createFramework,
  loopRuntime,
  type ModelMessage,
  type PageRequest,
  type Playbook,
  type ResourcePage,
  type Source,
  type ThreadRef,
  type ToolDefinition,
  textPage,
  toolInput,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { cliSource } from './cli-source.js';
import { memoryStore } from './memory-store.js';
import { type ModelStep, scriptedModel } from './scripted-model.js';

const MODEL = { provider: 'test', id: 'm' };
const SECRET = 'sk-live-0123456789abcdef';

const triage: Playbook = {
  id: 'triage',
  version: 1,
  description: 'Summarize a conversation',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!triage') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Read the conversation and report a summary.',
  initialStage: 'reading',
  stages: {
    reading: { description: 'Read', next: ['done'] },
    done: { description: 'Summarized', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

/** The CLI Source, readable: `<thread>` is the conversation now, `<thread>/<n>` one line. */
function readableCli() {
  const cli = cliSource();
  const reads: { ref: string; page: PageRequest }[] = [];
  const source: Source & { say: typeof cli.say } = {
    ...cli,
    threadOf: (ref) => `cli:${ref.split('/')[0]}` as ThreadRef,
    async read(ref, page): Promise<ResourcePage | null> {
      reads.push({ ref, page });
      if (ref === 'main') return textPage(`the conversation now (edited); token ${SECRET}`, page);
      return null;
    },
  };
  return { source, reads };
}

function toolResults(messages: ModelMessage[]) {
  return messages.flatMap((m) => (m.role === 'tool' ? [{ tool: m.toolName, text: m.text }] : []));
}

async function run(steps: ModelStep[], tools: ToolDefinition[] = []) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL });
  const { source, reads } = readableCli();
  const fyllo = createFramework({
    store: memoryStore(),
    runtime,
    sources: [source],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [{ ...triage, tools: tools.map((t) => t.name) }],
    tools,
    secrets: { API_TOKEN: SECRET },
  });
  await fyllo.start();
  await source.say('!triage this');
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.stop();
  return { model, reads };
}

describe('reading through a Source', () => {
  test("the card points to the Thread's object; the worker reads it, redacted; another Thread is not found", async () => {
    let card = '';
    const { model, reads } = await run([
      (request) => {
        card = request.messages.find((m) => m.role === 'user')?.text ?? '';
        const pointer = JSON.parse(card).threads[0].source as string;
        return {
          toolCalls: [
            { name: 'read', args: { resource: pointer } },
            { name: 'read', args: { resource: 'source/cli/random' } },
            { name: 'read', args: { resource: 'source/cli/main/9' } },
          ],
        };
      },
      { text: 'Read it.' },
    ]);
    expect(JSON.parse(card).threads).toEqual([
      { thread: 'cli:main', read: 'thread/cli:main', source: 'source/cli/main' },
    ]);
    const [own, other, missing] = toolResults(model.requests[1]?.messages ?? []).map((r) =>
      JSON.parse(r.text),
    );
    expect(own).toEqual({
      resource: 'source/cli/main',
      offset: 0,
      total: 61,
      text: 'the conversation now (edited); token [REDACTED]',
    });
    expect(other).toMatchObject({ resource: 'source/cli/random', error: 'not_found' });
    expect(missing).toMatchObject({ resource: 'source/cli/main/9', error: 'not_found' });
    // The other Thread never reached the Source.
    expect(reads.map((r) => r.ref)).toEqual(['main', 'main/9']);
  });

  test("a host tool reads with the worker's scope through ToolContext.sources", async () => {
    const seen: unknown[] = [];
    const quote: ToolDefinition<{ resource: string }> = {
      name: 'quote_source',
      description: 'Quote a Source resource.',
      input: toolInput({
        jsonSchema: { type: 'object', properties: { resource: { type: 'string' } } },
        validate: (v) => ({ value: v as { resource: string } }),
      }),
      risk: 'read',
      async invoke({ resource }, ctx) {
        const page = await ctx.sources.read(resource, { limit: 16 });
        seen.push(page);
        return { text: 'text' in page ? page.text : 'error' in page ? page.error : 'items' };
      },
    };
    const { reads } = await run(
      [
        {
          toolCalls: [
            { name: 'quote_source', args: { resource: 'source/cli/main' } },
            { name: 'quote_source', args: { resource: 'source/cli/random' } },
          ],
        },
        { text: 'Quoted.' },
      ],
      [quote],
    );
    expect(seen).toEqual([
      { resource: 'source/cli/main', offset: 0, total: 61, text: 'the conversation', next: 16 },
      expect.objectContaining({ resource: 'source/cli/random', error: 'not_found' }),
    ]);
    expect(reads).toEqual([{ ref: 'main', page: { limit: 16 } }]);
  });

  test('createFramework refuses a Source with read but no threadOf, and the reverse', () => {
    const cli = cliSource();
    const options = (source: Source) => ({
      store: memoryStore(),
      runtime: loopRuntime(scriptedModel([]), { model: MODEL }),
      sources: [source],
      gate: allowlistGate({}),
      playbooks: [triage],
    });
    expect(() => createFramework(options({ ...cli, read: async () => null }))).toThrow(
      "source 'cli': has read but no threadOf",
    );
    expect(() => createFramework(options({ ...cli, threadOf: () => undefined }))).toThrow(
      "source 'cli': has threadOf but no read",
    );
  });
});
