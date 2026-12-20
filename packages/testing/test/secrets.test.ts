// Constraint tests for secrets (design 05, "Credentials"): a secret never reaches the model or
// a message. The real loop with a scripted model; no tokens.
import {
  allowlistGate,
  createFramework,
  type FrameworkOptions,
  type Playbook,
  REDACTED,
  type ToolDefinition,
  toolInput,
} from '@fyllo-agent/core';
import type { ModelMessage } from '@fyllo-agent/core/spi';
import { assert, describe, expect, test } from 'vitest';
import { memoryStore } from '../src/memory-store.js';
import type { ModelStep, RecordedRequest } from '../src/scripted-model.js';
import { playbook, recordingSource, stubRuntime } from './helpers/framework-fixtures.js';
import { triage as baseTriage, report, runLoop, toolResults } from './helpers/run-fixtures.js';

// Built at runtime, so the repository holds no token-shaped string.
const GITHUB_TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const API_KEY = 'vault-api-key-0042';

const triage: Playbook = {
  ...baseTriage,
  instructions: 'Look the issue up with vault_lookup and report a summary.',
  tools: ['vault_lookup', 'notes_publish'],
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
  options: Partial<Pick<FrameworkOptions, 'secrets' | 'prompt'>> = {},
) {
  return runLoop(steps, {
    playbook: triage,
    say,
    options: { tools: [vaultLookup, notesPublish], ...options },
  });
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

describe('constraint: a secret never reaches the model or a message', () => {
  test('a secret a tool resolves and returns: not in read, the model or a message', async () => {
    const { model, cli, ticket } = await run(
      [
        { toolCalls: [{ name: 'vault_lookup', args: {} }] },
        (request) => ({
          toolCalls: [{ name: 'read', args: { resource: `${card(request).ticket.read}/tool/1` } }],
        }),
        // A model that learned the key anyway (from somewhere the framework can't see) and posts it.
        report({
          state: 'ready',
          stage: 'done',
          message: `Done. The key was ${API_KEY}, the token ${GITHUB_TOKEN}.`,
        }),
        { text: 'Reported.' },
      ],
      '!triage the vault',
      { secrets: { API_KEY } },
    );

    const page = JSON.parse(toolResults(model.requests[2]?.messages)[1]?.text ?? '{}');
    expect(page.text).toContain(`looked up with key ${REDACTED}`);
    expect(handedToModel(model.requests)).not.toContain(API_KEY);

    expect(ticket.toolCalls).toMatchObject([{ n: 1, outcome: 'ok' }]);

    expect(cli.sent.map((m) => m.text)).toEqual([
      `Done. The key was ${REDACTED}, the token ${REDACTED}.`,
    ]);
    expect(JSON.stringify(cli.sent)).not.toContain(API_KEY);
    expect(model.remaining()).toBe(0);
  });

  test('a token a person pasted into the Trigger: redacted in the card and in read', async () => {
    const { model, ticket, store } = await run(
      [
        (request) => ({
          toolCalls: [{ name: 'read', args: { resource: `trigger/${card(request).trigger.id}` } }],
        }),
        { text: 'Read it.' },
      ],
      `!triage it fails with my token ${GITHUB_TOKEN}`,
    );
    expect(store.snapshot().triggers[0]?.text).toBe(
      `!triage it fails with my token ${GITHUB_TOKEN}`,
    );
    expect(ticket.title).toBe(`!triage it fails with my token ${REDACTED}`);
    expect(model.requests[0]?.messages[0]?.text).toContain(`my token ${REDACTED}`);
    expect(toolResults(model.requests[1]?.messages)[0]?.text).toContain(`my token ${REDACTED}`);
    expect(handedToModel(model.requests)).not.toContain(GITHUB_TOKEN);
  });

  test('titles, acknowledgements, outgoing messages and recovery previews redact before cutting', async () => {
    const key = 'alphaBeta-BRAVODEMO';
    const title = 'x'.repeat(70) + key;
    const store = memoryStore();
    const rt = stubRuntime();
    const src = recordingSource();
    const framework = createFramework({
      store,
      runtime: rt.runtime,
      sources: [src.source],
      gate: allowlistGate({ cli: { humans: ['alice'] } }),
      playbooks: [
        {
          ...playbook,
          communication: { ...playbook.communication, ackTemplate: (t) => t.title, maxWords: 3 },
        },
      ],
      secrets: { key },
    });
    await framework.start();
    await src.say('!echo', { title });
    await framework.settle();
    const [spec] = rt.sessions.values();
    assert.isDefined(spec);
    const post = () =>
      spec.tools[0]?.invoke({
        state: 'blocked',
        summary: 's'.repeat(591) + key,
        message: `here is ${key}`,
      });
    await post();
    await post();
    await framework.settle();
    rt.emit({ type: 'error', session: spec.key, message: 'e'.repeat(191) + key, transient: true });
    await framework.stop();
    const [ticket] = store.snapshot().tickets;
    assert.isDefined(ticket);
    expect(store.snapshot().triggers[0]?.title).toBe(title);
    expect(ticket.title).toBe('x'.repeat(70) + REDACTED);
    expect(ticket.mandate.scope).toBe(ticket.title);
    expect(src.sent.map((m) => m.text)).toEqual([ticket.title, `here is ${REDACTED}`]);
    expect(ticket.assignments.at(-1)?.recovery).toContain('Your previous session failed');
    expect(
      JSON.stringify([rt.sent, ticket.assignments.at(-1)?.recovery, ticket.shortName]),
    ).not.toMatch(/alphabeta/i);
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

  test('ctx.redact: what a tool publishes loses secrets and token patterns', async () => {
    published.length = 0;
    const note = `key ${API_KEY}, token ${GITHUB_TOKEN}`;
    await run(
      [{ toolCalls: [{ name: 'notes_publish', args: { text: note } }] }, { text: 'Published.' }],
      '!triage the vault',
      { secrets: { API_KEY } },
    );
    expect(published).toEqual([`key ${REDACTED}, token ${REDACTED}`]);
  });
});
