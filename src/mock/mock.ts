import { version } from '../util/version.ts';
import { errorMessage, safeJsonParse } from '../util/json.ts';
import { classifyMessage, isRecord } from '../util/jsonrpc.ts';
import type { Store } from '../store/store.ts';

const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

async function* lines(source: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of source) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    yield buffer;
  }
}

/**
 * A stdio MCP server that answers from a recorded session: the same initialize
 * result, and for each request the recorded response (exact params first,
 * otherwise the latest for that tool). Lets a client be pointed at a
 * deterministic stand-in for a real server.
 */
export async function runMock(opts: { store: Store; sessionId: string }): Promise<void> {
  const session = opts.store.getSession(opts.sessionId);
  if (!session) {
    throw new Error(`session ${opts.sessionId} not found`);
  }
  process.stderr.write(
    `[mcp-devtools] mock server "${session.name}" replaying session ${session.id} (${new Date(session.startedAt).toISOString()})\n`,
  );

  const write = (msg: unknown): void => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const handle = (msg: unknown): void => {
    const c = classifyMessage(msg);
    if (c.kind !== 'request') {
      return;
    }
    const params = isRecord(msg) ? msg.params : undefined;
    // The recorded response carries the old id; it must answer *this* request.
    const reply = (body: unknown): void => {
      write({ ...(isRecord(body) ? body : { result: body }), jsonrpc: '2.0', id: c.id });
    };

    if (c.method === 'ping') {
      reply({ result: {} });
      return;
    }
    if (c.method === 'initialize') {
      const recorded = opts.store.latestRequest(session.id, 'initialize');
      const parsed = recorded?.response ? safeJsonParse(recorded.response) : { ok: false as const, error: 'nothing recorded' };
      if (parsed.ok && isRecord(parsed.value) && 'result' in parsed.value) {
        reply(parsed.value);
        return;
      }
      const requested =
        isRecord(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      reply({
        result: {
          protocolVersion: requested,
          capabilities: {},
          serverInfo: { name: `${session.name} (mcp-devtools mock)`, version: version() },
        },
      });
      return;
    }
    const tool = isRecord(params) && typeof params.name === 'string' ? params.name : undefined;
    const recorded = opts.store.findRecordedResponse(session.id, c.method, params, tool);
    if (recorded?.response) {
      const parsed = safeJsonParse(recorded.response);
      if (parsed.ok) {
        reply(parsed.value);
        return;
      }
    }
    reply({
      error: {
        code: -32603,
        message: `mcp-devtools mock: nothing recorded for ${c.method}${tool ? ` ${tool}` : ''} in this session`,
      },
    });
  };

  try {
    for await (const line of lines(process.stdin)) {
      const text = line.trim();
      if (!text) {
        continue;
      }
      const parsed = safeJsonParse(text);
      if (!parsed.ok) {
        continue;
      }
      const messages = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      for (const msg of messages) {
        handle(msg);
      }
    }
  } catch (err) {
    process.stderr.write(`[mcp-devtools] mock server stopped: ${errorMessage(err)}\n`);
  }
}
