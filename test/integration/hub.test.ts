import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ServerDefinition } from '../../src/config/types.ts';
import { createPanelHandler } from '../../src/panel/router.ts';
import { startHub, type Hub, type HubOptions } from '../../src/proxy/hub.ts';
import { Store } from '../../src/store/store.ts';
import { INITIALIZE, RawHttpClient, fixture, waitFor } from '../helpers.ts';

interface TestHub {
  hub: Hub;
  store: Store;
  close(): Promise<void>;
}

/** Starts a hub that is torn down when the test ends, whether it passed or failed. */
async function startTestHub(t: TestContext, servers: Record<string, ServerDefinition>, onlog?: HubOptions['onlog']): Promise<TestHub> {
  const store = Store.memory();
  const panel = createPanelHandler({ store, mode: 'hub', port: 0, dbPath: ':memory:' });
  const hub = await startHub({ config: { servers }, store, port: 0, host: '127.0.0.1', fallback: panel, onlog });
  let closed = false;
  const ctx: TestHub = {
    hub,
    store,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      await hub.close();
      store.close();
    },
  };
  t.after(() => ctx.close());
  return ctx;
}

function startSdkHttpFixture(): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.execPath, [fixture('sdk-server.ts'), 'http', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr!.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`HTTP fixture did not start: ${buffer}`)), 15_000);
    child.stderr!.on('data', (chunk: string) => {
      buffer += chunk;
      const match = buffer.match(/listening (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ url: `http://127.0.0.1:${match[1]}/mcp`, stop: () => child.kill() });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`HTTP fixture exited early with code ${code}: ${buffer}`));
    });
  });
}

function rawServer(): ServerDefinition {
  return { type: 'stdio', command: process.execPath, args: [fixture('raw-echo-server.ts')] };
}

test('an SDK client talks to a stdio server through the hub', async (t) => {
  const ctx = await startTestHub(t, { fx: { type: 'stdio', command: process.execPath, args: [fixture('sdk-server.ts')] } });
  const client = new Client({ name: 'hub-test', version: '2.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(ctx.hub.serverUrl('fx')));
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 4);
    const echo = (await client.callTool({ name: 'echo', arguments: { text: 'via hub' } })) as {
      content: { text: string }[];
    };
    assert.equal(echo.content[0]!.text, 'via hub');
    const fail = (await client.callTool({ name: 'fail', arguments: {} })) as { isError?: boolean };
    assert.equal(fail.isError, true);
    assert.equal(ctx.hub.activeSessions(), 1);

    await transport.terminateSession();
    await waitFor(() => ctx.hub.activeSessions() === 0, { what: 'the session to be torn down after DELETE' });
  } finally {
    await client.close();
  }

  const sessions = ctx.store.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.name, 'fx');
  assert.equal(sessions[0]!.mode, 'http');
  assert.equal(sessions[0]!.client, 'hub-test 2.0.0');
  assert.equal(sessions[0]!.server, 'sdk-fixture 1.2.3');
  assert.match(sessions[0]!.endReason ?? '', /client terminated the session/);
  const calls = ctx.store.queryExchanges({ method: 'tools/call', limit: 10 }).items;
  assert.deepEqual(
    calls.map((c) => [c.tool, c.status]).sort(),
    [
      ['echo', 'success'],
      ['fail', 'isError'],
    ],
  );
  assert.ok(calls.every((c) => c.durationMs !== null && c.durationMs >= 0));
});

test('an SDK client talks to a Streamable HTTP server through the hub', async (t) => {
  const upstream = await startSdkHttpFixture();
  t.after(upstream.stop);
  const ctx = await startTestHub(t, { remote: { type: 'http', url: upstream.url, headers: { 'x-trace': 'devtools' } } });
  const client = new Client({ name: 'hub-http-test', version: '2.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(ctx.hub.serverUrl('remote')));
  try {
    await client.connect(transport);
    const echo = (await client.callTool({ name: 'echo', arguments: { text: 'http all the way' } })) as {
      content: { text: string }[];
    };
    assert.equal(echo.content[0]!.text, 'http all the way');
    await client.callTool({ name: 'slow', arguments: { ms: 150 } });
    await transport.terminateSession();
    await waitFor(() => ctx.hub.activeSessions() === 0, { what: 'the HTTP session to be torn down' });
  } finally {
    await client.close();
  }

  const [session] = ctx.store.listSessions();
  assert.equal(session!.server, 'sdk-fixture 1.2.3');
  assert.equal(session!.client, 'hub-http-test 2.0.0');
  const slow = ctx.store.queryExchanges({ method: 'tools/call', limit: 10 }).items.find((c) => c.tool === 'slow')!;
  assert.equal(slow.status, 'success');
  assert.ok(slow.durationMs! >= 100, `measured ${slow.durationMs} ms`);
  upstream.stop();
});

test('the ingress follows the Streamable HTTP contract', async (t) => {
  const ctx = await startTestHub(t, { raw: rawServer() });
  const url = ctx.hub.serverUrl('raw');

  // Both content types must be acceptable.
  const strict = await new RawHttpClient(url).postText(JSON.stringify(INITIALIZE), { 'content-type': 'application/json' });
  assert.equal(strict.status, 406);

  // JSON-only clients get a JSON answer and a session id.
  const http = new RawHttpClient(url);
  const init = await http.post(INITIALIZE, 'application/json');
  assert.equal(init.status, 200);
  assert.ok(init.contentType.startsWith('application/json'));
  assert.ok(http.sessionId, 'the session id is returned on the initialize response');
  assert.deepEqual(init.messages, [{ jsonrpc: '2.0', id: 1, result: { echo: INITIALIZE } }]);

  // Wrong content type.
  const wrongType = await http.postText('{}', {
    'content-type': 'text/plain',
    accept: 'application/json, text/event-stream',
    'mcp-session-id': http.sessionId!,
  });
  assert.equal(wrongType.status, 415);

  // Invalid JSON.
  const invalid = await http.postText('{not json', {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-session-id': http.sessionId!,
  });
  assert.equal(invalid.status, 400);

  // Later requests must carry the session id, and it must be a known one.
  assert.equal((await new RawHttpClient(url).post({ jsonrpc: '2.0', id: 2, method: 'x' })).status, 400);
  const unknown = new RawHttpClient(url, { 'mcp-session-id': 'does-not-exist' });
  const unknownRes = await unknown.post({ jsonrpc: '2.0', id: 2, method: 'x' });
  assert.equal(unknownRes.status, 404);

  // Notifications and responses get a 202 with no body.
  const notification = await http.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.status, 202);
  assert.equal(notification.messages.length, 0);

  // A server-initiated request during a call rides on that call's stream.
  const ask = await http.post({ jsonrpc: '2.0', id: 10, method: 'ask' });
  assert.equal(ask.status, 200);
  assert.ok(ask.contentType.startsWith('text/event-stream'));
  assert.equal(ask.messages.length, 2);
  assert.equal((ask.messages[0] as { method: string }).method, 'test/pingClient');
  assert.equal((ask.messages[1] as { id: number }).id, 10);
  assert.equal((await http.post({ jsonrpc: '2.0', id: 9001, result: { ok: true } })).status, 202);

  // Batched requests share one stream; on SSE each answer is sent as soon as it is ready.
  const batch = await http.post([
    { jsonrpc: '2.0', id: 11, method: 'slow', params: { ms: 80 } },
    { jsonrpc: '2.0', id: 12, method: 'fast' },
  ]);
  assert.deepEqual(
    batch.messages.map((m) => (m as { id: number }).id).sort(),
    [11, 12],
  );
  assert.equal((batch.messages[0] as { id: number }).id, 12, 'the fast answer is not held back by the slow one');
  // In JSON mode the whole batch is one document, kept in request order.
  const jsonBatch = await http.post(
    [
      { jsonrpc: '2.0', id: 13, method: 'slow', params: { ms: 30 } },
      { jsonrpc: '2.0', id: 14, method: 'fast' },
    ],
    'application/json',
  );
  assert.deepEqual(
    jsonBatch.messages.map((m) => (m as { id: number }).id),
    [13, 14],
  );

  // With a GET stream open, server-initiated messages go there instead.
  const stream = await http.openServerStream();
  const pushed: unknown[] = [];
  const consuming = (async () => {
    for await (const message of stream) {
      pushed.push(message);
    }
  })();
  await http.post({ jsonrpc: '2.0', id: 20, method: 'ask' });
  await waitFor(() => pushed.length > 0, { what: 'a message on the GET stream' });
  assert.equal((pushed[0] as { method: string }).method, 'test/pingClient');

  assert.equal((await http.delete()).status, 200);
  await consuming;
  await waitFor(() => ctx.hub.activeSessions() === 0);

  const ping = ctx.store.queryExchanges({ method: 'test/pingClient', limit: 10 }).items;
  assert.equal(ping.length, 2, 'both server-initiated requests were recorded');
  assert.ok(ping.every((p) => p.direction === 's2c'));
  // The one that was answered succeeded; the other was still open when the session ended.
  assert.deepEqual(ping.map((p) => p.status).sort(), ['aborted', 'success']);
});

test('a crashing upstream turns into a clear error instead of a hang', async (t) => {
  const ctx = await startTestHub(t, { raw: rawServer() });
  const http = new RawHttpClient(ctx.hub.serverUrl('raw'));
  await http.post(INITIALIZE, 'application/json');

  const crash = await http.post({ jsonrpc: '2.0', id: 5, method: 'crash' }, 'application/json');
  assert.equal(crash.status, 200);
  const response = crash.messages[0] as { id: number; error: { code: number; message: string } };
  assert.equal(response.id, 5);
  assert.equal(response.error.code, -32603);
  assert.match(response.error.message, /exited with code 3/);

  await waitFor(() => ctx.hub.activeSessions() === 0, { what: 'the dead session to be removed' });
  assert.equal((await http.post({ jsonrpc: '2.0', id: 6, method: 'x' })).status, 404, 'the session is gone');

  const exchange = ctx.store.queryExchanges({ method: 'crash', limit: 1 }).items[0]!;
  assert.equal(exchange.status, 'error');
  assert.match(exchange.error ?? '', /exited with code 3/);
  assert.match(ctx.store.listSessions()[0]!.endReason ?? '', /exited with code 3/);
});

test('an unreachable upstream is reported when the session is opened', async (t) => {
  const ctx = await startTestHub(t, { gone: { type: 'sse', url: 'http://127.0.0.1:1/sse' } });
  const res = await new RawHttpClient(ctx.hub.serverUrl('gone')).post(INITIALIZE);
  assert.equal(res.status, 502);
  assert.match(JSON.stringify(res.messages), /Cannot reach the server/);
  assert.equal(ctx.hub.activeSessions(), 0);
});

test('requests with a foreign Host or Origin are rejected', async (t) => {
  const ctx = await startTestHub(t, { raw: rawServer() });
  const evil = await fetch(`${ctx.hub.url}/api/health`, { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  const same = await fetch(`${ctx.hub.url}/api/health`, { headers: { origin: ctx.hub.url } });
  assert.equal(same.status, 200);

  // DNS rebinding: the TCP connection is loopback but the Host header is not.
  const rebound = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: ctx.hub.port, path: '/api/health', headers: { host: 'evil.example' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(rebound, 403);
});

test('a typo in the server name yields a helpful 404', async (t) => {
  const ctx = await startTestHub(t, { raw: rawServer() });
  const res = await fetch(`${ctx.hub.url}/rw/mcp`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /Unknown server "rw".*Configured: raw/);
});

test('the hub says what it refused and when sessions come and go', async (t) => {
  // A client that cannot connect is diagnosed from these lines, so they name the cause.
  const logs: string[] = [];
  const saw = (line: string): void => assert.ok(logs.includes(line), `not logged. Got:\n${logs.join('\n')}`);
  const ctx = await startTestHub(t, { raw: rawServer() }, (level, message) => logs.push(`${level} ${message}`));
  const client = new RawHttpClient(ctx.hub.serverUrl('raw'));

  assert.equal((await client.post(INITIALIZE)).status, 200);
  saw('info client connected to "/raw/mcp"');

  assert.equal((await client.postText('{}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await fetch(`${ctx.hub.url}/nope/mcp`, { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await client.post({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, 'text/plain')).status, 406);
  saw('warn rejected POST /raw/mcp: Content-Type must be application/json, got "text/plain"');
  saw('warn rejected POST /nope/mcp: no server named "nope" (configured: raw)');
  saw('warn rejected POST /raw/mcp: the client must accept application/json or text/event-stream, got "text/plain"');

  assert.equal((await client.delete()).status, 200);
  await waitFor(() => ctx.hub.activeSessions() === 0, { what: 'the session to end' });
  saw('info session on "/raw/mcp" closed: client terminated the session');
});

test('server names that would shadow the panel are refused', async (t) => {
  await assert.rejects(
    () =>
      startHub({
        config: { servers: { api: rawServer() } },
        store: Store.memory(),
        port: 0,
        host: '127.0.0.1',
        fallback: async () => undefined,
      }),
    /not a usable server name/,
  );
});
