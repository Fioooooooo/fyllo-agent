// Constraint tests for secrets (design 05, "Credentials"): a secret never reaches the model or
// a message. The real loop with a scripted model; no tokens.
import {
  allowlistGate,
  createFramework,
  type FrameworkOptions,
  loopRuntime,
  type ModelMessage,
  type Playbook,
  REDACTED,
  type Ticket,
  type ToolDefinition,
  toolInput,
} from '@fyllo-agent/core';
import { describe, expect, test } from 'vitest';
import { cliSource } from './cli-source.js';
import { memoryStore } from './memory-store.js';
import { type ModelStep, type RecordedRequest, scriptedModel } from './scripted-model.js';

const MODEL = { provider: 'test', id: 'm' };
// Built at runtime, so the repository holds no token-shaped string.
const GITHUB_TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const API_KEY = 'vault-api-key-0042';

const triage: Playbook = {
  id: 'triage',
  version: 1,
  description: 'Summarize an issue',
  match: (t) => (t.kind === 'message' && t.text.startsWith('!triage') ? 'start' : 'no'),
  mode: 'auto',
  priority: 'normal',
  instructions: 'Look the issue up with vault_lookup and report a summary.',
  tools: ['vault_lookup', 'notes_publish'],
  initialStage: 'reading',
  stages: {
    reading: { description: 'Read the issue', next: ['done'] },
    done: { description: 'Summarized', next: [], terminal: 'done' },
  },
  communication: { ack: 'none', progress: 'none', maxWords: 50 },
};

/** A host tool that uses a secret, and wrongly echoes it. */
const vaultLookup: ToolDefinition<Record<string, never>> = {
  name: 'vault_lookup',
  description: 'Look something up with the API key.',
  input: toolInput({ jsonSchema: { type: 'object' }, validate: () => ({ value: {} }) }),
  risk: 'read',
  async invoke(_, ctx) {
    const key = await ctx.secrets.get('API_KEY');
    return { text: `looked up with key ${key}`, data: { key } };
  },
};

/** What `notes_publish` sent out, as the outside world got it. */
const published: string[] = [];

/** A host tool that publishes text the model wrote, through `ctx.redact`. */
const notesPublish: ToolDefinition<{ text: string }> = {
  name: 'notes_publish',
  description: 'Publish a note.',
  input: toolInput({
    jsonSchema: { type: 'object', properties: { text: { type: 'string' } } },
    validate: (v) => ({ value: { text: String((v as { text?: unknown }).text) } }),
  }),
  risk: 'draft',
  async invoke({ text }, ctx) {
    published.push(ctx.redact(text));
    return { text: 'Published.' };
  },
};

async function run(
  steps: ModelStep[],
  say: string,
  options: Partial<Pick<FrameworkOptions, 'secrets' | 'redact' | 'prompt'>> = {},
) {
  const model = scriptedModel(steps);
  const runtime = loopRuntime(model, { model: MODEL });
  const store = memoryStore();
  const cli = cliSource();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [triage],
    tools: [vaultLookup, notesPublish],
    ...options,
  });
  await fyllo.start();
  await cli.say(say);
  for (let i = 0; i < 100; i++) {
    await fyllo.settle();
    if (!runtime.busy()) break;
    await runtime.idle();
  }
  await fyllo.stop();
  const ticket = store.snapshot().tickets[0] as Ticket;
  return { model, cli, store, ticket };
}

/**
 * Everything the framework handed the model: prompt sections, cards, Inputs and tool results.
 * The assistant's own messages are left out: what the model writes, it already knew.
 */
function handedToModel(requests: RecordedRequest[]): string {
  return JSON.stringify(
    requests.map((r) => ({
      system: r.system,
      context: r.context,
      messages: r.messages.filter((m: ModelMessage) => m.role !== 'assistant'),
    })),
  );
}

/** The assignment card: the first message of a worker's conversation. */
function card(request: RecordedRequest): { ticket: { read: string }; trigger: { id: string } } {
  return JSON.parse(request.messages[0]?.text ?? '{}');
}

function toolText(request: RecordedRequest | undefined, index: number): string {
  return request?.messages.filter((m) => m.role === 'tool')[index]?.text ?? '';
}

const report = (message: string): ModelStep => ({
  toolCalls: [
    {
      name: 'report',
      args: { state: 'ready', stage: 'done', summary: 'Looked it up', message },
    },
  ],
});

describe('constraint: a secret never reaches the model or a message', () => {
  test('a secret a tool resolves and returns: not in its result, the ledger, read or a message', async () => {
    const { model, cli, store, ticket } = await run(
      [
        { toolCalls: [{ name: 'vault_lookup', args: {} }] },
        (request) => ({
          toolCalls: [{ name: 'read', args: { resource: `${card(request).ticket.read}/tool/1` } }],
        }),
        // A model that learned the key anyway (from somewhere the framework can't see) and posts it.
        report(`Done. The key was ${API_KEY}, the token ${GITHUB_TOKEN}.`),
        { text: 'Reported.' },
      ],
      '!triage the vault',
      // A resolver: the value is known only once the tool resolved it.
      { secrets: { get: async (name) => (name === 'API_KEY' ? API_KEY : '') } },
    );

    expect(toolText(model.requests[1], 0)).toBe(`looked up with key ${REDACTED}`);
    const page = JSON.parse(toolText(model.requests[2], 1));
    expect(page.text).toContain(`looked up with key ${REDACTED}`);
    expect(handedToModel(model.requests)).not.toContain(API_KEY);

    expect(store.snapshot().toolCalls).toEqual([
      expect.objectContaining({
        text: `looked up with key ${REDACTED}`,
        data: { key: REDACTED },
      }),
    ]);
    expect(ticket.toolCalls).toMatchObject([{ n: 1, outcome: 'ok' }]);

    expect(cli.sent.map((m) => m.text)).toEqual([
      `Done. The key was ${REDACTED}, the token ${REDACTED}.`,
    ]);
    expect(JSON.stringify(cli.sent)).not.toContain(API_KEY);
    expect(model.remaining()).toBe(0);
  });

  test('a token a person pasted into the Trigger: redacted in the card and in read', async () => {
    const { model, ticket } = await run(
      [
        (request) => ({
          toolCalls: [{ name: 'read', args: { resource: `trigger/${card(request).trigger.id}` } }],
        }),
        { text: 'Read it.' },
      ],
      `!triage it fails with my token ${GITHUB_TOKEN}`,
    );
    expect(ticket.title).toBe(`!triage it fails with my token ${GITHUB_TOKEN}`);
    expect(model.requests[0]?.messages[0]?.text).toContain(`my token ${REDACTED}`);
    expect(toolText(model.requests[1], 0)).toContain(`my token ${REDACTED}`);
    expect(handedToModel(model.requests)).not.toContain(GITHUB_TOKEN);
  });

  test('a token where text is cut is redacted before the cut, so no part of it shows', async () => {
    // The card previews 2,000 characters of the Trigger; the token starts 9 characters before.
    const text = `!triage ${'x'.repeat(1982)} ${GITHUB_TOKEN} after`;
    expect(text.indexOf(GITHUB_TOKEN)).toBe(1991);
    const { model } = await run([{ text: 'Seen.' }], text);
    const shown = model.requests[0]?.messages[0]?.text ?? '';
    // The marker itself may be cut; the token is gone either way.
    expect(shown).toContain('x [REDACT');
    expect(handedToModel(model.requests)).not.toContain(GITHUB_TOKEN.slice(0, 8));
  });

  test("a record's values are redacted from the start, also in the system prompt", async () => {
    const { model } = await run([{ text: 'Nothing to do.' }], `!triage key ${API_KEY}`, {
      secrets: { API_KEY },
      prompt: { team: `Never print ${API_KEY}.` },
    });
    const request = model.requests[0];
    expect(JSON.stringify(request?.system)).toContain(`Never print ${REDACTED}.`);
    expect(request?.messages[0]?.text).toContain(`key ${REDACTED}`);
    expect(handedToModel(model.requests)).not.toContain(API_KEY);
  });

  test('redact.values and redact.patterns add to what is redacted', async () => {
    const { model, cli } = await run(
      [report('Values: model-key-77 and ACME-1234-5678.'), { text: 'Done.' }],
      '!triage model-key-77',
      { redact: { values: ['model-key-77'], patterns: [/(?<keep>ACME-)\d{4}-\d{4}/] } },
    );
    expect(model.requests[0]?.messages[0]?.text).toContain(`!triage ${REDACTED}`);
    expect(cli.sent.map((m) => m.text)).toEqual([`Values: ${REDACTED} and ACME-${REDACTED}.`]);
  });

  test('ctx.redact: what a tool publishes loses secrets resolved so far and token patterns', async () => {
    published.length = 0;
    const note = `key ${API_KEY}, token ${GITHUB_TOKEN}, extra model-key-77`;
    await run(
      [
        { toolCalls: [{ name: 'notes_publish', args: { text: note } }] },
        { toolCalls: [{ name: 'vault_lookup', args: {} }] },
        { toolCalls: [{ name: 'notes_publish', args: { text: note } }] },
        { text: 'Published.' },
      ],
      '!triage the vault',
      {
        secrets: { get: async (name) => (name === 'API_KEY' ? API_KEY : '') },
        redact: { values: ['model-key-77'] },
      },
    );
    expect(published).toEqual([
      // Before the tool resolved the key, the framework doesn't know it.
      `key ${API_KEY}, token ${REDACTED}, extra ${REDACTED}`,
      `key ${REDACTED}, token ${REDACTED}, extra ${REDACTED}`,
    ]);
  });

  test('a tool asking for a secret that is not configured fails, naming the secret', async () => {
    const { model, ticket } = await run(
      [{ toolCalls: [{ name: 'vault_lookup', args: {} }] }, { text: 'No key.' }],
      '!triage',
    );
    expect(toolText(model.requests[1], 0)).toBe(
      "The tool failed: secret 'API_KEY' is not configured",
    );
    expect(ticket.toolCalls).toMatchObject([{ n: 1, outcome: 'failed' }]);
  });
});

describe('createFramework: secrets checks at startup', () => {
  test('refuses a redact pattern that matches the empty string, and a secret that is not a string', () => {
    expect(() =>
      createFramework({
        store: memoryStore(),
        runtime: loopRuntime(scriptedModel(), { model: MODEL }),
        sources: [cliSource()],
        gate: allowlistGate({ cli: { humans: ['me'] } }),
        playbooks: [triage],
        tools: [vaultLookup, notesPublish],
        secrets: { API_KEY: 42 as unknown as string },
        redact: { patterns: [/a*/] },
      }),
    ).toThrow(
      [
        'Invalid Fyllo configuration:',
        "- secret 'API_KEY' is not a string",
        '- redact.patterns[0] (/a*/) matches the empty string',
      ].join('\n'),
    );
  });
});
