import { parseSseStream } from '../proxy/http/sse.ts';

/**
 * Plays a scripted set of sessions through a hub, so `mcp-devtools demo` has
 * realistic data to show: busy sessions, tool errors, slow calls, progress
 * notifications, an image, a crash and a replay.
 */

/** The smallest Streamable HTTP client that can drive the hub; no SDK needed. */
class MiniClient {
  private readonly url: string;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(url: string) {
    this.url = url;
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async deliver(res: Response): Promise<unknown[]> {
    const sid = res.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }
    const type = res.headers.get('content-type') ?? '';
    const messages: unknown[] = [];
    if (res.body && type.includes('text/event-stream')) {
      for await (const event of parseSseStream(res.body)) {
        if (!event.event || event.event === 'message') {
          messages.push(JSON.parse(event.data));
        }
      }
    } else if (res.body && type.includes('application/json')) {
      messages.push(JSON.parse(await res.text()));
    } else {
      await res.text();
    }
    return messages;
  }

  async request(method: string, params?: unknown): Promise<unknown[]> {
    const id = this.nextId++;
    const res = await fetch(this.url, { method: 'POST', headers: this.headers(), body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) });
    return this.deliver(res);
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await fetch(this.url, { method: 'POST', headers: this.headers(), body: JSON.stringify({ jsonrpc: '2.0', method, params }) });
  }

  async connect(client: { name: string; version: string }): Promise<MiniClient> {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: client });
    await this.notify('notifications/initialized');
    return this;
  }

  call(name: string, args: Record<string, unknown>): Promise<unknown[]> {
    return this.request('tools/call', { name, arguments: args });
  }

  async close(): Promise<void> {
    if (this.sessionId) {
      await fetch(this.url, { method: 'DELETE', headers: { 'mcp-session-id': this.sessionId } });
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface DemoResult {
  replayedExchangeId: string | null;
}

export async function playDemoTraffic(hub: { url: string; serverUrl(name: string): string }): Promise<DemoResult> {
  const url = hub.serverUrl('demo');

  // A normal, productive session.
  const claude = await new MiniClient(url).connect({ name: 'claude-code', version: '2.1.3' });
  await claude.request('tools/list');
  await claude.call('read_file', { path: 'README.md' });
  await claude.call('search', { query: 'createApp' });
  await claude.call('read_file', { path: 'src/app.ts' });
  await claude.call('run_query', { sql: 'select * from invoices order by amount desc' });
  await sleep(150);
  await claude.call('fetch_url', { url: 'https://example.com/api/status' });
  await claude.call('read_file', { path: 'src/core.ts' });
  const missed = await claude.call('read_file', { path: 'src/missing.ts' });
  void missed;
  await sleep(120);
  await claude.close();

  // A second client that runs into errors and slow calls.
  const cursor = await new MiniClient(url).connect({ name: 'cursor', version: '1.0.0' });
  await cursor.request('tools/list');
  await cursor.call('run_query', { sql: 'delete from invoices where 1=1' });
  await cursor.call('fetch_url', { url: 'https://slow.example.com/timeout' });
  await cursor.call('screenshot', { url: 'https://example.com', full_page: true });
  await cursor.call('search', { query: 'port', max_results: 2 });
  await sleep(200);
  await cursor.close();

  // A session that ends badly: the server crashes mid-call.
  const doomed = await new MiniClient(url).connect({ name: 'zed', version: '0.190.0' });
  await doomed.call('read_file', { path: 'package.json' });
  await doomed.call('crash', {});
  // Nothing to close: the session ended with the server.

  // Replay the failed read with a corrected path, so a replay shows up too.
  const list = (await (await fetch(`${hub.url}/api/exchanges?name=demo&status=error&limit=20`)).json()) as {
    items: { id: string; tool: string | null; preview: string | null }[];
  };
  const target = list.items.find((item) => item.tool === 'read_file' && (item.preview ?? '').includes('missing')) ?? list.items[0];
  let replayedExchangeId: string | null = null;
  if (target) {
    const replay = await fetch(`${hub.url}/api/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ exchangeId: target.id, params: { name: 'read_file', arguments: { path: 'src/core.ts' } } }),
    });
    if (replay.ok) {
      const body = (await replay.json()) as { replay: { id: string } };
      replayedExchangeId = body.replay.id;
    }
  }
  return { replayedExchangeId };
}
