// Reference MCP server built on the official SDK, available over stdio
// (`node sdk-server.ts stdio`) or Streamable HTTP (`node sdk-server.ts http`).
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const tools = [
  {
    name: 'echo',
    description: 'Echoes the text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'slow',
    description: 'Waits before answering',
    inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
  },
  { name: 'crash', description: 'Exits without answering', inputSchema: { type: 'object', properties: {} } },
];

const server = new Server({ name: 'sdk-fixture', version: '1.2.3' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  switch (name) {
    case 'echo':
      return { content: [{ type: 'text', text: String(args['text'] ?? '') }] };
    case 'fail':
      return { content: [{ type: 'text', text: 'boom: file not found' }], isError: true };
    case 'slow':
      await new Promise((resolve) => setTimeout(resolve, Number(args['ms'] ?? 200)));
      return { content: [{ type: 'text', text: 'done' }] };
    case 'crash':
      process.exit(3);
    default:
      return { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true };
  }
});

process.stderr.write('sdk-fixture ready\n');

const mode = process.argv[2] ?? 'stdio';
if (mode === 'stdio') {
  await server.connect(new StdioServerTransport());
} else {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  const http = createServer((req, res) => {
    void transport.handleRequest(req, res);
  });
  await server.connect(transport);
  http.listen(Number(process.argv[3] ?? '0'), '127.0.0.1', () => {
    const address = http.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    process.stderr.write(`listening ${port}\n`);
  });
}
