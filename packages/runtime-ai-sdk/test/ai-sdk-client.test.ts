import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { PermanentError, TransientError } from '@fyllo-agent/core';
import type { ModelRequest } from '@fyllo-agent/core/spi';
import { type ModelContractScenario, modelClientContract } from '@fyllo-agent/testing/contract';
import { afterAll, describe, expect, test } from 'vitest';
import { aiSdkClient, classify, toAiMessages } from '../src/ai-sdk-client.js';
import { type ChatReply, fakeChatServer, textOf } from './helpers/fake-chat-server.js';

const server = await fakeChatServer();
afterAll(() => server.close());

const gateway = createOpenAICompatible({
  name: 'gateway',
  baseURL: server.url,
  apiKey: 'test-key',
});
const client = aiSdkClient({ providers: { gateway }, maxRetries: 0 });
// The contract suite asks for provider 'test'.
const contractClient = aiSdkClient({ providers: { test: gateway }, maxRetries: 0 });

/** The fake server plays each contract scenario as an OpenAI-compatible API would. */
function replyFor(
  scenario: ModelContractScenario,
): ChatReply | ((r: Parameters<typeof server.reply>[0]) => ChatReply) {
  switch (scenario.kind) {
    case 'echo_last_message':
      return (r) => ({ content: textOf(r.messages.at(-1)?.content) });
    case 'echo_prompt':
      return (r) => ({
        content: r.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n\n'),
      });
    case 'tool_call':
      return {
        toolCalls: [
          { id: 'call_abc', name: scenario.name, arguments: JSON.stringify(scenario.args) },
        ],
      };
    case 'usage':
      return {
        content: 'ok',
        usage: { prompt_tokens: scenario.inputTokens, completion_tokens: scenario.outputTokens },
      };
    case 'hang':
      return { hang: true };
    case 'fail':
      return { status: scenario.status, error: `failed with ${scenario.status}` };
  }
}

modelClientContract('aiSdkClient with @ai-sdk/openai-compatible', (scenario) => {
  const reply = replyFor(scenario);
  server.reply = typeof reply === 'function' ? reply : () => reply;
  return contractClient;
});

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: { provider: 'gateway', id: 'some-model' },
  system: [{ name: 'base', text: '# Base' }],
  context: [{ name: 'stage', text: '# Stage' }],
  messages: [{ role: 'user', text: 'hi' }],
  tools: [
    {
      name: 'lookup',
      description: 'Look up',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    },
  ],
  signal: new AbortController().signal,
  ...over,
});

describe('aiSdkClient', () => {
  test('the request: model id, two system messages (stable, then context), tools, effort', async () => {
    server.reply = () => ({
      content: 'ok',
      usage: {
        prompt_tokens: 50,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    });
    const response = await client.complete(
      request({ model: { provider: 'gateway', id: 'some-model', effort: 'low' } }),
    );
    const sent = server.requests.at(-1);
    expect(sent?.model).toBe('some-model');
    expect(sent?.messages.map((m) => [m.role, textOf(m.content)])).toEqual([
      ['system', '# Base'],
      ['system', '# Stage'],
      ['user', 'hi'],
    ]);
    expect(sent?.tools?.map((t) => t.function.name)).toEqual(['lookup']);
    expect(sent?.reasoning_effort).toBe('low');
    expect(response).toEqual({
      text: 'ok',
      toolCalls: [],
      usage: { inputTokens: 50, outputTokens: 1, cacheReadTokens: 40 },
      finish: 'stop',
    });
  });

  test('tool calls and results in the conversation reach the API in its format', async () => {
    server.reply = () => ({ content: 'done' });
    await client.complete(
      request({
        messages: [
          { role: 'user', text: 'look up a and b' },
          {
            role: 'assistant',
            toolCalls: [
              { id: 'c1', name: 'lookup', args: { q: 'a' } },
              { id: 'c2', name: 'lookup', args: { q: 'b' } },
            ],
          },
          { role: 'tool', toolCallId: 'c1', toolName: 'lookup', text: 'A' },
          {
            role: 'tool',
            toolCallId: 'c2',
            toolName: 'lookup',
            text: 'Not allowed: no',
            isError: true,
          },
        ],
      }),
    );
    const sent = server.requests.at(-1)?.messages.slice(2);
    expect(sent?.[1]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } },
        { id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"q":"b"}' } },
      ],
    });
    expect(sent?.slice(2).map((m) => [m.role, m.tool_call_id, textOf(m.content)])).toEqual([
      ['tool', 'c1', 'A'],
      ['tool', 'c2', 'Not allowed: no'],
    ]);
  });

  test('a call with arguments that are not JSON comes back as is; the loop answers it', async () => {
    server.reply = () => ({ toolCalls: [{ id: 'c9', name: 'lookup', arguments: '{"q":' }] });
    const response = await client.complete(request());
    expect(response.toolCalls).toEqual([{ id: 'c9', name: 'lookup', args: '{"q":' }]);
    expect(response.finish).toBe('tool_calls');
    // Sent back later, the unusable arguments become {}.
    expect(toAiMessages([{ role: 'assistant', toolCalls: response.toolCalls }])).toEqual([
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'c9', toolName: 'lookup', input: {} }],
      },
    ]);
  });

  test('length and content filter finishes', async () => {
    server.reply = () => ({ content: 'cut', finish: 'length' });
    expect((await client.complete(request())).finish).toBe('length');
    server.reply = () => ({ content: '', finish: 'content_filter' });
    const filtered = await client.complete(request());
    expect(filtered.finish).toBe('stop');
    expect(filtered.text).toBeUndefined();
  });

  test('configuration errors are permanent', async () => {
    await expect(
      client.complete(request({ model: { provider: 'other', id: 'm' } })),
    ).rejects.toThrow("no provider 'other' in aiSdkClient (configured: gateway)");
    await expect(
      client.complete(request({ model: { provider: 'gateway', id: 'm', effort: 'turbo' } })),
    ).rejects.toBeInstanceOf(PermanentError);
  });

  test('stableSystemOptions go on the stable system message only', async () => {
    const seen: unknown[] = [];
    const custom = aiSdkClient({
      providers: {
        p: (id) => {
          const model = gateway.languageModel(id);
          return {
            ...model,
            provider: model.provider,
            modelId: model.modelId,
            specificationVersion: model.specificationVersion,
            supportedUrls: model.supportedUrls,
            doGenerate: (options) => {
              seen.push(options.prompt);
              return model.doGenerate(options);
            },
            doStream: (options) => model.doStream(options),
          };
        },
      },
      maxRetries: 0,
      stableSystemOptions: { gateway: { cache: true } },
    });
    server.reply = () => ({ content: 'ok' });
    await custom.complete(request({ model: { provider: 'p', id: 'm' } }));
    expect((seen[0] as unknown[]).slice(0, 2)).toMatchObject([
      { role: 'system', content: '# Base', providerOptions: { gateway: { cache: true } } },
      { role: 'system', content: '# Stage' },
    ]);
    expect((seen[0] as { providerOptions?: unknown }[])[1]?.providerOptions).toBeUndefined();
  });

  test('classify: abort passes through; unknown errors are transient', () => {
    const controller = new AbortController();
    controller.abort();
    const abort = new Error('aborted');
    expect(classify(abort, controller.signal)).toBe(abort);
    expect(classify(new TypeError('fetch failed'))).toBeInstanceOf(TransientError);
    const invalid = Object.assign(new Error('bad prompt'), { name: 'AI_InvalidPromptError' });
    expect(classify(invalid)).toBeInstanceOf(PermanentError);
  });
});
