import { createInterface } from 'node:readline';
import { demoScreenshotBase64 } from './image.ts';

/**
 * A small stdio MCP server used by `mcp-devtools demo`. It behaves like a
 * typical real server — fast calls, slow calls, tool errors, progress
 * notifications, an image result, stderr logging and a way to crash — so the
 * panel has something representative to show.
 */

const FILES: Record<string, string> = {
  'src/app.ts': `import { createApp } from './core.ts';\n\nconst app = createApp({ port: 3000 });\napp.listen();\n`,
  'src/core.ts': `export function createApp(opts: { port: number }) {\n  return { listen: () => console.log(\`listening on \${opts.port}\`) };\n}\n`,
  'README.md': `# demo-service\n\nA tiny service used in MCP DevTools screenshots.\n\n- \`src/app.ts\` — entry point\n- \`src/core.ts\` — app factory\n`,
  'package.json': `{\n  "name": "demo-service",\n  "version": "0.3.1",\n  "type": "module"\n}\n`,
};

const ROWS = [
  { id: 1, customer: 'globex', amount: 1290, currency: 'USD' },
  { id: 2, customer: 'acme', amount: 420, currency: 'EUR' },
  { id: 3, customer: 'initech', amount: 9150, currency: 'USD' },
  { id: 4, customer: 'umbrella', amount: 77, currency: 'GBP' },
];

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file from the demo repository.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Repository-relative path' } },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Full-text search across the demo repository.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        max_results: { type: 'number', default: 10 },
      },
      required: ['query'],
    },
  },
  {
    name: 'run_query',
    description: 'Run a read-only SQL query against the demo database.',
    inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
  },
  {
    name: 'fetch_url',
    description: 'Fetch a URL and return the first bytes of the body.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of a page.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' }, full_page: { type: 'boolean' } }, required: ['url'] },
  },
];

const send = (msg: unknown): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

const text = (t: string): unknown => ({ content: [{ type: 'text', text: t }] });
const failure = (t: string): unknown => ({ content: [{ type: 'text', text: t }], isError: true });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function callTool(id: string | number, name: string, args: Record<string, unknown>): Promise<void> {
  const started = Date.now();
  const log = (line: string): void => {
    process.stderr.write(`[demo] ${line}\n`);
  };
  switch (name) {
    case 'read_file': {
      const path = String(args['path'] ?? '');
      log(`read_file ${path}`);
      if (!(path in FILES)) {
        send({ jsonrpc: '2.0', id, result: failure(`File not found: ${path}. Known files: ${Object.keys(FILES).join(', ')}`) });
        return;
      }
      send({ jsonrpc: '2.0', id, result: text(FILES[path]!) });
      return;
    }
    case 'search': {
      const query = String(args['query'] ?? '').toLowerCase();
      const max = Number(args['max_results'] ?? 10);
      const matches = Object.entries(FILES)
        .map(([path, content]) => ({ path, line: content.toLowerCase().indexOf(query) + 1, snippet: content.split('\n').find((l) => l.toLowerCase().includes(query)) ?? '' }))
        .filter((m) => m.line > 0)
        .slice(0, max);
      log(`search "${query}" → ${matches.length} matches`);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: matches.length ? matches.map((m) => `${m.path}:${m.line}  ${m.snippet.trim()}`).join('\n') : `No matches for "${query}".` }],
          structuredContent: { query, matches },
        },
      });
      return;
    }
    case 'run_query': {
      const sql = String(args['sql'] ?? '');
      log(`run_query ${sql.slice(0, 60)}`);
      if (/\b(drop|delete|truncate|alter)\b/i.test(sql)) {
        await sleep(40);
        send({ jsonrpc: '2.0', id, result: failure('permission denied: the demo role is read-only') });
        return;
      }
      const progressToken = `${id}-progress`;
      for (const step of [0, 1, 2]) {
        await sleep(180);
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: step + 1, total: 4, message: ['planning', 'scanning', 'joining'][step] } });
      }
      await sleep(160);
      const width = Math.max(...ROWS.map((r) => r.customer.length));
      const table = ['id  customer'.padEnd(width + 7) + 'amount  currency', ...ROWS.map((r) => `${String(r.id).padEnd(4)}${r.customer.padEnd(width + 2)}${String(r.amount).padStart(6)}  ${r.currency}`)].join('\n');
      log(`run_query done in ${Date.now() - started}ms`);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: table }], structuredContent: { rows: ROWS, rowcount: ROWS.length } } });
      return;
    }
    case 'fetch_url': {
      const url = String(args['url'] ?? '');
      log(`GET ${url}`);
      await sleep(url.includes('timeout') ? 2000 : 620);
      if (url.includes('timeout')) {
        send({ jsonrpc: '2.0', id, result: failure(`Request timed out after 2000 ms: ${url}`) });
        return;
      }
      send({ jsonrpc: '2.0', id, result: text(`HTTP 200 · 14.2 KB · content-type text/html\n\n<!doctype html><html><head><title>${url}</title></head>…`) });
      return;
    }
    case 'screenshot': {
      log(`screenshot ${String(args['url'] ?? '')}`);
      await sleep(1150);
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            { type: 'text', text: `Screenshot of ${String(args['url'] ?? '')} (1280×800)` },
            { type: 'image', data: demoScreenshotBase64(), mimeType: 'image/png' },
          ],
        },
      });
      return;
    }
    case 'crash':
      log('crashing on purpose');
      process.exit(3);
    default:
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } });
  }
}

process.stderr.write('[demo] server ready\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write(`[demo] ignoring non-JSON input: ${line.slice(0, 80)}\n`);
    return;
  }
  if (msg.id === undefined || msg.method === undefined) {
    return;
  }
  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'demo-server', version: '0.3.1' },
        },
      });
      return;
    case 'ping':
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      return;
    case 'tools/call':
      void callTool(msg.id, String(msg.params?.name ?? ''), (msg.params?.arguments as Record<string, unknown>) ?? {});
      return;
    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
