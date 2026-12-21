# @fyllo-agent/kit-mcp

Install `@fyllo-agent/kit-mcp` and `@fyllo-agent/core`. Connect before creating the framework, pass the kit in `Playbook.kits` and call `await kit.close()` after `await fyllo.stop()`.

```ts
import { mcpServer } from '@fyllo-agent/kit-mcp';

const kit = await mcpServer({
  name: 'trace',
  transport: { command: 'node', args: ['trace-server.js'] },
  include: ['query'],
  risk: { query: 'read' },
});
```

## API

```ts
export interface McpKit extends WorkerKit {
  tools: ToolDefinition[];
  /** Closes the connection (and a stdio server's process). Call after `fyllo.stop()`. */
  close(): Promise<void>;
}

export function mcpServer(options: {
  /** Prefix of the tool names: `<name>_<tool>`. */
  name: string;
  transport:
    | { url: string; headers?: Record<string, string> }                                     // Streamable HTTP
    | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string };     // stdio, on the host
  /** Risk per server tool name, or a function. Unmapped tools are `irreversible`. */
  risk: Record<string, Risk> | ((tool: string) => Risk);
  /** Only these server tools. Default: all. */
  include?: string[];
  /** Add the server's `instructions` to the kit. Default false. */
  instructions?: boolean;
}): Promise<McpKit>;
```

The MCP TypeScript SDK client uses stdio or Streamable HTTP. Stdio programs run on the host outside the Sandbox; trust them as application code. They receive only `PATH` and the specified variables. Also register sensitive environment and header values with `createFramework({ secrets })` for redaction.

The kit reads the tool list at startup. Filter and classify by original name. Worker names use the prefix and replace non-alphanumeric characters except `_` and `-` with `_`. Keep the mapped names unique and within 64 characters: the model API refuses others. Server risk hints do not grant permission. Include server instructions only when trusted.

The model gets the server's input schema. Fyllo accepts a JSON object, passes the turn signal, and leaves field validation to the server. Text parts are joined by newlines, other parts become omission notices. `isError` is preserved and `structuredContent` becomes `data`. A dropped connection fails the call; no reconnection or tool refresh.
