import { PermanentError, TransientError } from '@fyllo-agent/core';
import { expect, test } from 'vitest';
import { type ModelContractScenario, modelClientContract } from '../src/contract/index.js';
import { type ModelStep, scriptedModel } from '../src/scripted-model.js';

/** The scripted model plays each contract scenario, so the suite itself is tested. */
function stepFor(scenario: ModelContractScenario): ModelStep {
  switch (scenario.kind) {
    case 'echo_last_message':
      return (request) => {
        const last = request.messages.at(-1);
        return { text: last && last.role !== 'assistant' ? last.text : '' };
      };
    case 'echo_prompt':
      return (request) => ({
        text: [...request.system, ...request.context].map((s) => s.text).join('\n\n'),
      });
    case 'tool_call':
      return { toolCalls: [{ name: scenario.name, args: scenario.args }] };
    case 'usage':
      return {
        text: 'ok',
        usage: { inputTokens: scenario.inputTokens, outputTokens: scenario.outputTokens },
      };
    case 'hang':
      return { hang: true };
    case 'fail':
      return {
        error: `HTTP ${scenario.status}`,
        transient: scenario.status === 429 || scenario.status >= 500,
      };
  }
}

modelClientContract('scriptedModel', (scenario) => scriptedModel([stepFor(scenario)]));

test('steps run in order; requests are recorded; an empty script fails permanently', async () => {
  const model = scriptedModel([{ text: 'one' }, { toolCalls: [{ name: 't', args: {} }] }]);
  const request = {
    model: { provider: 'p', id: 'm' },
    system: [],
    context: [],
    messages: [{ role: 'user' as const, text: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  };
  expect(await model.complete(request)).toMatchObject({ text: 'one', finish: 'stop' });
  expect(await model.complete(request)).toMatchObject({
    toolCalls: [{ id: 'call-1', name: 't' }],
    finish: 'tool_calls',
  });
  await expect(model.complete(request)).rejects.toBeInstanceOf(PermanentError);
  expect(model.requests).toHaveLength(3);
  expect(model.requests[0]).toMatchObject({ messages: [{ text: 'hi' }] });

  model.script({ error: 'slow down' });
  await expect(model.complete(request)).rejects.toBeInstanceOf(TransientError);
  expect(model.remaining()).toBe(0);
});
