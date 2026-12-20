import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'fixture', version: '1' },
  { capabilities: { tools: {} }, instructions: 'Read traces first.' },
);
const names = ['trace.query', 'erase'];
if (process.argv.includes('collision')) names.push('trace_query');
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: names.map((name) => ({
    name,
    description: name,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { order: { type: 'string' } } },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
  content: [
    { type: 'text', text: params.name },
    { type: 'text', text: process.env.EXPLICIT },
    { type: 'image', data: 'AA==', mimeType: 'image/png' },
  ],
  structuredContent: {
    pid: process.pid,
    vars: Object.keys(process.env)
      .filter((key) => key !== '__CF_USER_TEXT_ENCODING')
      .sort(),
  },
  isError: params.arguments?.order === 'bad',
}));
await server.connect(new StdioServerTransport());
