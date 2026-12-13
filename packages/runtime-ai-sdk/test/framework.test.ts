// The whole stack without tokens: framework → loopRuntime → aiSdkClient → AI SDK →
// @ai-sdk/openai-compatible → HTTP → a fake chat-completions server. And, opt-in, the same
// with a real model (see "live" below).
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  allowlistGate,
  createFramework,
  type LoopRuntime,
  loopRuntime,
  type Ticket,
} from '@fyllo-agent/core';
import { cliSource, echoPlaybook, memoryStore } from '@fyllo-agent/testing';
import { afterAll, expect, test } from 'vitest';
import { aiSdkClient } from '../src/ai-sdk-client.js';
import { type ChatRequest, fakeChatServer, textOf } from './helpers/fake-chat-server.js';

function stack(baseURL: string, apiKey: string, model: string) {
  const runtime: LoopRuntime = loopRuntime(
    aiSdkClient({
      providers: { gateway: createOpenAICompatible({ name: 'gateway', baseURL, apiKey }) },
    }),
    { model: { provider: 'gateway', id: model }, maxSteps: 10 },
  );
  const store = memoryStore();
  const cli = cliSource();
  const fyllo = createFramework({
    store,
    runtime,
    sources: [cli],
    gate: allowlistGate({ cli: { humans: ['me'] } }),
    playbooks: [echoPlaybook],
  });
  const say = async (text: string) => {
    await cli.say(text);
    for (let i = 0; i < 1000; i++) {
      await fyllo.settle();
      if (!runtime.busy()) return;
      await runtime.idle();
    }
  };
  return { fyllo, store, cli, say };
}

const server = await fakeChatServer();
afterAll(() => server.close());

test('!echo over HTTP: the model reports, the person gets the echo, then it finishes', async () => {
  server.reply = (r: ChatRequest) => {
    const last = r.messages.at(-1);
    if (last?.role === 'tool') return { content: 'Done for now.' };
    const text = textOf(last?.content);
    const report = text.includes('"!echo hello"')
      ? {
          state: 'ready',
          stage: 'echoed',
          summary: 'Echoed hello',
          message: 'hello',
          evidence: [{ name: 'echo_text', kind: 'text', value: 'hello' }],
        }
      : { state: 'progress', stage: 'done', summary: 'The person replied' };
    return {
      toolCalls: [
        { id: `call_${r.messages.length}`, name: 'report', arguments: JSON.stringify(report) },
      ],
    };
  };
  const { fyllo, store, cli, say } = stack(server.url, 'test-key', 'some-model');
  await fyllo.start();
  await say('!echo hello');
  expect(cli.sent.map((m) => m.text)).toEqual(['hello']);
  await say('thanks');
  expect(store.snapshot().tickets[0] as Ticket).toMatchObject({ status: 'ended', outcome: 'done' });

  const first = server.requests[0];
  expect(first?.messages.map((m) => m.role)).toEqual(['system', 'system', 'user']);
  expect(textOf(first?.messages[0]?.content)).toContain('# Fyllo worker');
  expect(textOf(first?.messages[1]?.content)).toContain('# Current stage: received');
  expect(first?.tools?.map((t) => t.function.name)).toEqual(['report', 'ack', 'handback', 'read']);
  await fyllo.stop();
});

// Live: runs only when FYLLO_LIVE_BASE_URL, FYLLO_LIVE_API_KEY and FYLLO_LIVE_MODEL are set,
// e.g. an OpenAI-compatible gateway. Costs a few thousand tokens.
const live = {
  baseURL: process.env.FYLLO_LIVE_BASE_URL,
  apiKey: process.env.FYLLO_LIVE_API_KEY,
  model: process.env.FYLLO_LIVE_MODEL,
};

test.skipIf(!live.baseURL || !live.apiKey || !live.model)(
  'live: a real model runs the echo playbook end to end',
  async () => {
    const { fyllo, store, cli, say } = stack(
      live.baseURL as string,
      live.apiKey as string,
      live.model as string,
    );
    await fyllo.start();
    await say('!echo blue whale');
    expect(cli.sent.map((m) => m.text)).toEqual(['blue whale']);
    expect((store.snapshot().tickets[0] as Ticket).stage).toBe('echoed');
    await say('thanks!');
    expect(store.snapshot().tickets[0] as Ticket).toMatchObject({
      status: 'ended',
      outcome: 'done',
    });
    await fyllo.stop();
  },
  120_000,
);
