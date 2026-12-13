import { PermanentError, TransientError } from '@fyllo-agent/core';
import type { ModelClient, ModelRequest, ModelResponse, ModelUsage } from '@fyllo-agent/core/spi';

/** What the scripted model answers to one request. */
export type ModelStep =
  | {
      text?: string;
      /** `id` defaults to `call-<n>`. */
      toolCalls?: { name: string; args: unknown; id?: string }[];
      /** Default `{ inputTokens: 1, outputTokens: 1 }`. */
      usage?: ModelUsage;
      /** Default: `tool_calls` when there are tool calls, else `stop`. */
      finish?: ModelResponse['finish'];
    }
  /** The request fails: `TransientError` unless `transient: false` (then `PermanentError`). */
  | { error: string; transient?: boolean }
  /** No answer until the request's signal aborts; then the request rejects. */
  | { hang: true }
  /** Decide from the request. */
  | ((request: ModelRequest) => ModelStep | Promise<ModelStep>);

/** A request as recorded: everything but the signal. */
export type RecordedRequest = Omit<ModelRequest, 'signal'>;

export interface ScriptedModel extends ModelClient {
  /** Every request, in order. */
  readonly requests: RecordedRequest[];
  /** Append steps to the script. */
  script(...steps: ModelStep[]): void;
  /** Steps not used yet. Tests should usually end with none. */
  remaining(): number;
}

/**
 * A `ModelClient` that answers from a script, one step per request, in order: no model, no
 * tokens. Pair it with `loopRuntime` to test the whole loop (guard, steering, events). When
 * the script runs out, requests fail with a `PermanentError`.
 */
export function scriptedModel(steps: ModelStep[] = []): ScriptedModel {
  const script = [...steps];
  const requests: RecordedRequest[] = [];
  let calls = 0;

  async function answer(step: ModelStep, request: ModelRequest): Promise<ModelResponse> {
    if (typeof step === 'function') return answer(await step(request), request);
    if ('error' in step) {
      throw step.transient === false
        ? new PermanentError(step.error)
        : new TransientError(step.error);
    }
    if ('hang' in step) {
      return new Promise((_, reject) => {
        const onAbort = () => reject(request.signal.reason ?? new Error('aborted'));
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    const toolCalls = (step.toolCalls ?? []).map((c) => ({
      id: c.id ?? `call-${++calls}`,
      name: c.name,
      args: c.args,
    }));
    const response: ModelResponse = {
      toolCalls,
      usage: step.usage ?? { inputTokens: 1, outputTokens: 1 },
      finish: step.finish ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    };
    if (step.text !== undefined) response.text = step.text;
    return response;
  }

  return {
    requests,
    async complete(request) {
      const { signal: _signal, ...recorded } = request;
      requests.push(structuredClone(recorded));
      const step = script.shift();
      if (!step) throw new PermanentError('scripted model: no step left in the script');
      return answer(step, request);
    },
    script(...more) {
      script.push(...more);
    },
    remaining: () => script.length,
  };
}
