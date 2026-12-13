import { PermanentError } from '@fyllo-agent/core';
import type { ModelClient, ModelRequest } from '@fyllo-agent/core/spi';
import { describe, expect, test } from 'vitest';

/**
 * What the model behind the client under test must do in one contract test. The adapter's
 * test connects each scenario to its own mock layer (a mock provider, a fake HTTP server), so
 * the suite runs without tokens and checks the adapter's translation both ways.
 */
export type ModelContractScenario =
  /** Answer with text: exactly the text of the last message it received (user or tool result). */
  | { kind: 'echo_last_message' }
  /** Answer with text: every system and context text it received, in order, joined by blank lines. */
  | { kind: 'echo_prompt' }
  /** Answer with one call of tool `name` with `args`, and no text. */
  | { kind: 'tool_call'; name: string; args: Record<string, unknown> }
  /** Answer "ok", reporting this usage. */
  | { kind: 'usage'; inputTokens: number; outputTokens: number }
  /** Never answer; the request is aborted. */
  | { kind: 'hang' }
  /** Fail with this HTTP status (or the provider's equivalent). */
  | { kind: 'fail'; status: 400 | 401 | 429 | 500 | 503 };

/**
 * The contract every `ModelClient` must pass (design 02, "Model clients and the loop helper").
 * Call it in a test file of the client package:
 *
 *   modelClientContract('aiSdkClient', (scenario) => clientWithMockProviderFor(scenario));
 */
export function modelClientContract(
  name: string,
  create: (scenario: ModelContractScenario) => ModelClient | Promise<ModelClient>,
): void {
  const base = (over: Partial<ModelRequest> = {}): ModelRequest => ({
    model: { provider: 'test', id: 'test-model' },
    system: [
      { name: 'base', text: '# Base\nYou are a test.' },
      { name: 'playbook', text: '# Playbook\nEcho things.' },
    ],
    context: [{ name: 'stage', text: '# Current stage: received' }],
    messages: [{ role: 'user', text: 'hello there' }],
    tools: [
      {
        name: 'lookup',
        description: 'Look something up',
        inputSchema: {
          type: 'object',
          properties: { q: { type: 'string' }, n: { type: 'integer' } },
          required: ['q'],
          additionalProperties: false,
        },
      },
    ],
    signal: new AbortController().signal,
    ...over,
  });

  describe(`${name}: ModelClient contract`, () => {
    test('a text answer', async () => {
      const client = await create({ kind: 'echo_last_message' });
      const response = await client.complete(base());
      expect(response.text).toBe('hello there');
      expect(response.toolCalls).toEqual([]);
      expect(response.finish).toBe('stop');
    });

    test('system sections and context sections reach the model, in order', async () => {
      const client = await create({ kind: 'echo_prompt' });
      const text = (await client.complete(base())).text ?? '';
      const at = ['# Base', '# Playbook', '# Current stage: received'].map((s) => text.indexOf(s));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    });

    test('a tool call comes back with an id, the name and the parsed arguments', async () => {
      const client = await create({ kind: 'tool_call', name: 'lookup', args: { q: 'x', n: 2 } });
      const response = await client.complete(base());
      expect(response.finish).toBe('tool_calls');
      expect(response.toolCalls).toHaveLength(1);
      expect(response.toolCalls[0]).toMatchObject({ name: 'lookup', args: { q: 'x', n: 2 } });
      expect(typeof response.toolCalls[0]?.id).toBe('string');
      expect(response.toolCalls[0]?.id).not.toBe('');
    });

    test('a conversation with a tool call and its result round-trips', async () => {
      const client = await create({ kind: 'echo_last_message' });
      const response = await client.complete(
        base({
          messages: [
            { role: 'user', text: 'look up x' },
            {
              role: 'assistant',
              text: 'Looking.',
              toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }],
            },
            { role: 'tool', toolCallId: 'c1', toolName: 'lookup', text: 'R-42' },
          ],
        }),
      );
      expect(response.text).toBe('R-42');
    });

    test('a failed tool result round-trips too', async () => {
      const client = await create({ kind: 'echo_last_message' });
      const response = await client.complete(
        base({
          messages: [
            { role: 'user', text: 'look up x' },
            { role: 'assistant', toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'x' } }] },
            {
              role: 'tool',
              toolCallId: 'c1',
              toolName: 'lookup',
              text: 'Not allowed: no',
              isError: true,
            },
          ],
        }),
      );
      expect(response.text).toBe('Not allowed: no');
    });

    test('usage is reported', async () => {
      const client = await create({ kind: 'usage', inputTokens: 11, outputTokens: 7 });
      const { usage } = await client.complete(base());
      expect(usage).toMatchObject({ inputTokens: 11, outputTokens: 7 });
    });

    test('an aborted request rejects promptly', async () => {
      const client = await create({ kind: 'hang' });
      const controller = new AbortController();
      const pending = client.complete(base({ signal: controller.signal }));
      setTimeout(() => controller.abort(new Error('interrupted')), 20);
      const outcome = await Promise.race([
        pending.then(
          () => 'resolved',
          () => 'rejected',
        ),
        new Promise((resolve) => setTimeout(() => resolve('still waiting'), 2000)),
      ]);
      expect(outcome).toBe('rejected');
    });

    for (const status of [429, 500, 503] as const) {
      test(`HTTP ${status} is not permanent (the framework retries in a fresh session)`, async () => {
        const client = await create({ kind: 'fail', status });
        const error = await client.complete(base()).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(PermanentError);
      });
    }

    for (const status of [400, 401] as const) {
      test(`HTTP ${status} is a PermanentError`, async () => {
        const client = await create({ kind: 'fail', status });
        await expect(client.complete(base())).rejects.toBeInstanceOf(PermanentError);
      });
    }
  });
}
