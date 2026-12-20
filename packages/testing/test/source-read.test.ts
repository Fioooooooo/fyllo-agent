// Reading through a Source end to end (design 02, v0.25): the card's `source` pointer, the
// worker's scope, a host tool's `ToolContext.sources`, redaction, and the startup check.
import { type ThreadRef, type ToolDefinition, toolInput } from '@fyllo-agent/core';
import { type PageRequest, type ResourcePage, type Source, textPage } from '@fyllo-agent/core/spi';
import { describe, expect, test } from 'vitest';
import type { CliSource } from '../src/cli-source.js';
import type { ModelStep } from '../src/scripted-model.js';
import { runLoop, toolResults, triage } from './helpers/run-fixtures.js';

const SECRET = 'sk-live-0123456789abcdef';

/** Makes the CLI Source readable: `<thread>` is the conversation now, `<thread>/<n>` one line. */
function readable(reads: { ref: string; page: PageRequest }[]) {
  return (cli: CliSource): Source => ({
    ...cli,
    threadOf: (ref) => `cli:${ref.split('/')[0]}` as ThreadRef,
    async read(ref, page): Promise<ResourcePage | null> {
      reads.push({ ref, page });
      if (ref === 'main') return textPage(`the conversation now (edited); token ${SECRET}`, page);
      return null;
    },
  });
}

async function run(steps: ModelStep[], tools: ToolDefinition[] = []) {
  const reads: { ref: string; page: PageRequest }[] = [];
  const { model } = await runLoop(steps, {
    playbook: { ...triage, tools: tools.map((t) => t.name) },
    say: '!triage this',
    source: readable(reads),
    options: { tools, secrets: { API_TOKEN: SECRET } },
  });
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
});

test('following grants Source reads only until unfollow, even within one turn', async () => {
  const reads: { ref: string; page: PageRequest }[] = [];
  const read = { name: 'read', args: { resource: 'source/cli/main' } };
  const args = { thread: 'cli:main' };
  const { model } = await runLoop(
    [
      {
        toolCalls: [
          read,
          { name: 'follow_thread', args },
          read,
          { name: 'unfollow_thread', args },
          read,
        ],
      },
      { text: 'Finished.' },
    ],
    {
      playbook: triage,
      say: '#issue !triage this',
      source: (cli) => ({
        ...readable(reads)(cli),
        start: (ctx) =>
          cli.start({
            ...ctx,
            receive: (t) => ctx.receive({ ...t, links: ['cli:main'] }),
          }),
      }),
    },
  );
  expect(
    toolResults(model.requests[1]?.messages)
      .filter((r) => r.tool === 'read')
      .map((r) => JSON.parse(r.text)),
  ).toMatchObject([
    { error: 'not_found' },
    { text: expect.stringContaining('conversation now') },
    { error: 'not_found' },
  ]);
  expect(reads.map((r) => r.ref)).toEqual(['main']);
});
