import { PermanentError, TransientError } from '@fyllo-agent/core';
import {
  type ModelClient,
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  type PromptSection,
  renderSections,
} from '@fyllo-agent/core/spi';
import {
  type ModelMessage as AiModelMessage,
  APICallError,
  type FinishReason,
  generateText,
  isStepCount,
  jsonSchema,
  type LanguageModel,
  RetryError,
  type SystemModelMessage,
  type ToolResultPart,
  type ToolSet,
  tool,
} from 'ai';

/** Anything that makes language models by id: an AI SDK provider, or a function. */
export type ModelSource =
  | { languageModel(modelId: string): LanguageModel }
  | ((modelId: string) => LanguageModel);

/** AI SDK provider options, passed through as is. */
export type ProviderOptions = NonNullable<SystemModelMessage['providerOptions']>;

export interface AiSdkClientOptions {
  /**
   * Model sources by name: `ModelRef.provider` picks one, `ModelRef.id` is the model id.
   * E.g. `{ gateway: createOpenAICompatible({ name: 'gateway', baseURL, apiKey }) }`.
   */
  providers: Record<string, ModelSource>;
  /**
   * Retries inside one model step (AI SDK backs off between them). Default 2. After that the
   * error reaches the framework, which retries the turn in a fresh session.
   */
  maxRetries?: number;
  /**
   * Provider options for the system message with the stable sections, e.g. an explicit cache
   * breakpoint: `{ anthropic: { cacheControl: { type: 'ephemeral' } } }`. Not needed for
   * providers that cache prompt prefixes automatically (OpenAI-compatible APIs).
   */
  stableSystemOptions?: ProviderOptions;
  /** Provider options for every request, e.g. `{ gateway: { user: 'fyllo' } }`. */
  providerOptions?: ProviderOptions;
}

/** `ModelRef.effort` values, passed to AI SDK as `reasoning`. */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];

/** HTTP statuses that retrying won't fix. Everything else is transient. */
const PERMANENT_STATUS = new Set([400, 401, 403, 404, 405, 413, 422]);

/**
 * A `ModelClient` on AI SDK (design 02, "Model clients and the loop helper"). One
 * `generateText` call per `complete()`, with tools that have no `execute`, so AI SDK returns
 * the tool calls and `loopRuntime` runs them through the guard.
 */
export function aiSdkClient(options: AiSdkClientOptions): ModelClient {
  return {
    async complete(request) {
      const model = resolveModel(options.providers, request);
      const effort = request.model.effort;
      if (effort !== undefined && !EFFORTS.includes(effort as Effort)) {
        throw new PermanentError(`unknown effort '${effort}': use one of ${EFFORTS.join(', ')}`);
      }
      try {
        const result = await generateText({
          model,
          instructions: instructions(request.system, request.context, options.stableSystemOptions),
          messages: toAiMessages(request.messages),
          tools: toAiTools(request),
          stopWhen: isStepCount(1),
          abortSignal: request.signal,
          maxRetries: options.maxRetries ?? 2,
          ...(effort ? { reasoning: effort as Effort } : {}),
          ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}),
        });
        const response: ModelResponse = {
          // Includes calls AI SDK marks invalid (bad JSON, unknown tool): the loop answers them.
          toolCalls: result.toolCalls.map((c) => ({
            id: c.toolCallId,
            name: c.toolName,
            args: c.input,
          })),
          usage: {
            inputTokens: result.usage.inputTokens ?? 0,
            outputTokens: result.usage.outputTokens ?? 0,
          },
          finish: toFinish(result.finishReason),
        };
        const cacheRead = result.usage.inputTokenDetails?.cacheReadTokens;
        if (cacheRead !== undefined) response.usage.cacheReadTokens = cacheRead;
        if (result.text !== '') response.text = result.text;
        return response;
      } catch (error) {
        throw classify(error, request.signal);
      }
    },
  };
}

function resolveModel(
  providers: AiSdkClientOptions['providers'],
  request: ModelRequest,
): LanguageModel {
  const source = providers[request.model.provider];
  if (!source) {
    const known = Object.keys(providers).join(', ') || 'none';
    throw new PermanentError(
      `no provider '${request.model.provider}' in aiSdkClient (configured: ${known})`,
    );
  }
  try {
    return typeof source === 'function'
      ? source(request.model.id)
      : source.languageModel(request.model.id);
  } catch (error) {
    throw new PermanentError(
      `provider '${request.model.provider}' has no model '${request.model.id}': ${message(error)}`,
    );
  }
}

/** Two system messages: the stable sections (cacheable), then this request's context. */
export function instructions(
  system: PromptSection[],
  context: PromptSection[],
  stableOptions?: ProviderOptions,
): SystemModelMessage[] {
  const messages: SystemModelMessage[] = [];
  if (system.length > 0) {
    const stable: SystemModelMessage = { role: 'system', content: renderSections(system) };
    if (stableOptions) stable.providerOptions = stableOptions;
    messages.push(stable);
  }
  if (context.length > 0) messages.push({ role: 'system', content: renderSections(context) });
  return messages;
}

/** Fyllo's conversation in AI SDK's format. Consecutive tool results form one tool message. */
export function toAiMessages(messages: ModelMessage[]): AiModelMessage[] {
  const out: AiModelMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      const content: Exclude<Extract<AiModelMessage, { role: 'assistant' }>['content'], string> =
        [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const call of m.toolCalls) {
        // An invalid call's raw input (unparsable JSON) can't be sent back as arguments.
        content.push({
          type: 'tool-call',
          toolCallId: call.id,
          toolName: call.name,
          input: isObject(call.args) ? call.args : {},
        });
      }
      out.push({ role: 'assistant', content: content.length > 0 ? content : '' });
    } else {
      const part: ToolResultPart = {
        type: 'tool-result',
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        output: m.isError ? { type: 'error-text', value: m.text } : { type: 'text', value: m.text },
      };
      const last = out.at(-1);
      if (last?.role === 'tool') last.content.push(part);
      else out.push({ role: 'tool', content: [part] });
    }
  }
  return out;
}

/** Tools without `execute`: AI SDK returns the calls instead of running them. */
function toAiTools(request: ModelRequest): ToolSet {
  return Object.fromEntries(
    request.tools.map((t) => [
      t.name,
      tool({
        description: t.description,
        inputSchema: jsonSchema(t.inputSchema as Parameters<typeof jsonSchema>[0]),
      }),
    ]),
  );
}

function toFinish(reason: FinishReason): ModelResponse['finish'] {
  switch (reason) {
    case 'tool-calls':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'error':
    case 'interrupted':
      return 'error';
    default:
      // 'stop', 'content-filter' (a refusal is an answer), 'other'
      return 'stop';
  }
}

/**
 * Fyllo's error classes (design 02, "Errors"): HTTP 400, 401, 403, 404, 405, 413 and 422, and
 * errors in the request itself, are permanent; rate limits, timeouts, 5xx and network
 * failures are transient. An abort is passed through unchanged.
 */
export function classify(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return error;
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    const status = cause.statusCode;
    const text = `model API error${status ? ` ${status}` : ''}: ${cause.message}`;
    return status !== undefined && PERMANENT_STATUS.has(status) && !cause.isRetryable
      ? new PermanentError(text, { cause })
      : new TransientError(text, { cause });
  }
  if (error instanceof PermanentError || error instanceof TransientError) return error;
  const name = error instanceof Error ? error.name : '';
  // AI SDK errors about the request or the setup, not the API's state.
  if (
    /^AI_(InvalidPrompt|InvalidArgument|NoSuchModel|LoadAPIKey|LoadSetting|UnsupportedFunctionality|InvalidMessageRole|MessageConversion)Error$/.test(
      name,
    )
  ) {
    return new PermanentError(message(error), { cause: error });
  }
  return new TransientError(message(error), { cause: error });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
