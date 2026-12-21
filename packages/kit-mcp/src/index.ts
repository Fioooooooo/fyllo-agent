import { createRequire } from 'node:module';
import { type Risk, type ToolDefinition, toolInput, type WorkerKit } from '@fyllo-agent/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export interface McpKit extends WorkerKit {
  tools: ToolDefinition[];
  /** Closes the connection (and a stdio server's process). Call after `fyllo.stop()`. */
  close(): Promise<void>;
}

export async function mcpServer(options: {
  /** Prefix of the tool names: `<name>_<tool>`. */
  name: string;
  transport:
    | { url: string; headers?: Record<string, string> } // Streamable HTTP
    | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }; // stdio, on the host
  /** Risk per server tool name, or a function. Unmapped tools are `irreversible`. */
  risk: Record<string, Risk> | ((tool: string) => Risk);
  /** Only these server tools. Default: all. */
  include?: string[];
  /** Add the server's `instructions` to the kit. Default false. */
  instructions?: boolean;
}): Promise<McpKit> {
  const { transport, risk, include } = options;
  const pkg = createRequire(import.meta.url)('../package.json');
  const client = new Client({ name: pkg.name, version: pkg.version });
  // The SDK merges its default environment even with an explicit env. Node skips undefined entries.
  const connection =
    'url' in transport
      ? new StreamableHTTPClientTransport(new URL(transport.url), {
          requestInit: { headers: transport.headers },
        })
      : new StdioClientTransport({
          ...transport,
          env: {
            ...Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((key) => [key, undefined])),
            PATH: process.env.PATH as string,
            ...transport.env,
          },
        });
  await client.connect(connection);
  const tools: ToolDefinition[] = [];
  const names = new Set<string>();
  try {
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        if (include && !include.includes(tool.name)) continue;
        const name = `${options.name}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_');
        if (name.length > 64) throw new Error(`MCP tool name exceeds 64 characters: ${name}`);
        if (names.has(name)) throw new Error(`Duplicate MCP tool name: ${name}`);
        names.add(name);
        tools.push({
          name,
          description: tool.description ?? '',
          risk:
            typeof risk === 'function'
              ? risk(tool.name)
              : Object.hasOwn(risk, tool.name)
                ? (risk[tool.name] as Risk)
                : 'irreversible',
          input: toolInput<Record<string, unknown>>({
            jsonSchema: tool.inputSchema,
            validate(value) {
              return value !== null && typeof value === 'object' && !Array.isArray(value)
                ? { value: value as Record<string, unknown> }
                : { issues: [{ message: 'Expected a JSON object' }] };
            },
          }),
          async invoke(args, ctx) {
            const result = (await client.callTool({ name: tool.name, arguments: args }, undefined, {
              signal: ctx.signal,
            })) as CallToolResult;
            return {
              text: result.content
                .map((part) =>
                  part.type === 'text' ? part.text : `[${part.type} content omitted]`,
                )
                .join('\n'),
              isError: result.isError,
              data: result.structuredContent,
            };
          },
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    tools,
    ...(options.instructions ? { instructions: client.getInstructions() } : {}),
    close: () => client.close(),
  };
}
