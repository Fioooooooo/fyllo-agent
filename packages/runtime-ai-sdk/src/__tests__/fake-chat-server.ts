// A local stand-in for an OpenAI-compatible `/chat/completions` endpoint, for tests: the
// requests go through the real @ai-sdk/openai-compatible provider and real HTTP.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ChatRequest {
  model: string;
  messages: { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }[];
  tools?: { type: 'function'; function: { name: string } }[];
  reasoning_effort?: string;
}

/** What to answer: a chat completion message, an HTTP error, or nothing at all. */
export type ChatReply =
  | {
      content?: string | null;
      toolCalls?: { id: string; name: string; arguments: string }[];
      finish?: string;
      usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        prompt_tokens_details?: { cached_tokens: number };
      };
    }
  | { status: number; error: string }
  | { hang: true };

export interface FakeChatServer {
  /** Base URL for `createOpenAICompatible({ baseURL })`. */
  url: string;
  /** Every request body, in order. */
  requests: ChatRequest[];
  /** Decides the reply to each request. */
  reply: (request: ChatRequest) => ChatReply;
  close(): Promise<void>;
}

export async function fakeChatServer(): Promise<FakeChatServer> {
  const hanging = new Set<ServerResponse>();
  const state: FakeChatServer = {
    url: '',
    requests: [],
    reply: () => ({ content: 'ok' }),
    async close() {
      for (const res of hanging) res.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = JSON.parse(await read(req)) as ChatRequest;
    state.requests.push(body);
    const reply = state.reply(body);
    if ('hang' in reply) {
      hanging.add(res);
      req.on('close', () => hanging.delete(res));
      return;
    }
    if ('status' in reply) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: reply.error, type: 'test_error' } }));
      return;
    }
    const toolCalls = reply.toolCalls?.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.arguments },
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chatcmpl-${state.requests.length}`,
        object: 'chat.completion',
        created: 1_764_000_000,
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: reply.content ?? null,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: reply.finish ?? (toolCalls ? 'tool_calls' : 'stop'),
          },
        ],
        usage: {
          prompt_tokens: reply.usage?.prompt_tokens ?? 10,
          completion_tokens: reply.usage?.completion_tokens ?? 2,
          total_tokens: (reply.usage?.prompt_tokens ?? 10) + (reply.usage?.completion_tokens ?? 2),
          ...(reply.usage?.prompt_tokens_details
            ? { prompt_tokens_details: reply.usage.prompt_tokens_details }
            : {}),
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return state;
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** The text of a chat message's content (string, or an array of text parts). */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text) : ''))
      .join('');
  }
  return '';
}
