# @fyllo-agent/kit-mcp

`mcpServer` connects to an MCP server over stdio or Streamable HTTP and exposes selected tools as a WorkerKit.

## Rules

- Stdio servers run on the host, outside the Sandbox. Use trusted programs.
- Classify tools by their server names. Unmapped tools count as `irreversible`.
- The application opens the connection before creating the framework and closes it after stopping the engine.

## Design

[Playbook kits](../../content/docs/design/03-playbooks.md#kits) and [risk levels](../../content/docs/design/05-safety.md#risk-levels)

## Source layout

`src/index.ts`: connection setup, tool selection, schema and result translation, shutdown.

## Docs

[API and example](../../content/docs/usage/reference/kit-mcp.md)
