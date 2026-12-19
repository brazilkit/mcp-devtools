import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ServerDefinition } from '../../src/config/types.ts';
import type { ExchangeDetailResponse, ExchangeSummary, OverviewResponse, Page, ReplayResponse, UpdatesResponse } from '../../src/panel/api-types.ts';
import { createPanelHandler } from '../../src/panel/router.ts';
import { startHub, type Hub } from '../../src/proxy/hub.ts';
import { Store } from '../../src/store/store.ts';
import { fixture, waitFor } from '../helpers.ts';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

async function startTestHub(t: TestContext, servers: Record<string, ServerDefinition>): Promise<{ hub: Hub; store: Store }> {
  const store = Store.memory();
  const panel = createPanelHandler({ store, mode: 'hub', port: 0, dbPath: ':memory:', hubServers: servers });
  const hub = await startHub({ config: { servers }, store, port: 0, host: '127.0.0.1', fallback: panel });
  let closed = false;
  t.after(async () => {
    if (!closed) {
      closed = true;
      await hub.close();
      store.close();
    }
  });
  return { hub, store };
}

test('the panel API lists, explains, replays and exports recorded traffic', async (t) => {
  const ctx = await startTestHub(t, {
    fx: { type: 'stdio', command: process.execPath, args: [fixture('sdk-server.ts')], env: { FIXTURE_SECRET: 'upstream-secret-value' } },
  });
  const { hub, store } = ctx;
  const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${hub.url}${path}`, init);
  const postJson = (path: string, body: unknown): Promise<Response> =>
    api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const client = new Client({ name: 'panel-test', version: '3.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(hub.serverUrl('fx')));
  await client.connect(transport);
  await client.listTools();
  await client.callTool({ name: 'echo', arguments: { text: 'first call', api_key: SECRET } });
  await client.callTool({ name: 'fail', arguments: {} });
  await transport.terminateSession();
  await waitFor(() => hub.activeSessions() === 0, { what: 'the session to end' });
  await client.close();

  const health = (await (await api('/api/health')).json()) as { ok: boolean; mode: string; version: string };
  assert.deepEqual([health.ok, health.mode], [true, 'hub']);
  assert.ok(health.version);

  const overview = (await (await api('/api/overview')).json()) as OverviewResponse;
  const server = overview.servers.find((s) => s.name === 'fx')!;
  assert.deepEqual([server.calls, server.errors, server.configured, server.transport, server.live], [2, 1, true, 'stdio', 0]);
  assert.equal(overview.latency.count, 2);
  assert.equal(overview.latency.errors, 1);
  assert.equal(overview.sessions.length, 1);
  assert.equal(overview.sessions[0]!.live, false);
  assert.equal(overview.hub.servers[0], 'fx');

  const page = (await (await api('/api/exchanges?method=tools/call')).json()) as Page<ExchangeSummary>;
  assert.deepEqual(
    page.items.map((c) => [c.tool, c.status]),
    [
      ['fail', 'isError'],
      ['echo', 'success'],
    ],
  );
  assert.equal(page.next, null);
  const failed = (await (await api('/api/exchanges?status=error')).json()) as Page<ExchangeSummary>;
  assert.equal(failed.items.length, 1);
  assert.equal(failed.items[0]!.tool, 'fail');
  assert.equal(failed.items[0]!.error, 'boom: file not found');
  assert.equal(((await (await api('/api/exchanges?q=first%20call')).json()) as Page<ExchangeSummary>).items.length, 1);

  const echo = page.items.find((c) => c.tool === 'echo')!;
  const detail = (await (await api(`/api/exchanges/${echo.id}`)).json()) as ExchangeDetailResponse;
  assert.equal(detail.session.name, 'fx');
  assert.equal(detail.session.client, 'panel-test 3.0.0');
  assert.ok(JSON.stringify(detail.exchange.request).includes('first call'));
  assert.equal((detail.toolSchema as unknown as { properties: { text: { type: string } } }).properties.text.type, 'string');
  assert.ok(detail.events.some((e) => e.kind === 'stderr' && e.data.includes('sdk-fixture ready')));

  const since = store.currentSeq();
  const updates = (await (await api('/api/updates?since=0')).json()) as UpdatesResponse;
  assert.ok(updates.seq >= since);
  assert.ok(updates.counts.exchange >= 4);
  assert.ok(updates.exchangeIds.includes(echo.id));
  const quiet = (await (await api(`/api/updates?since=${updates.seq}`)).json()) as UpdatesResponse;
  assert.equal(quiet.counts.exchange, 0);

  const sessionDetail = (await (await api(`/api/sessions/${detail.session.id}`)).json()) as { session: { live: boolean }; latency: { count: number } };
  assert.equal(sessionDetail.session.live, false);
  assert.equal(sessionDetail.latency.count, 2);

  // How the server was reached stays in the store (replay needs it) and out of every panel response.
  assert.ok(store.getSessionUpstream(detail.session.id), 'the store keeps the upstream config for replay');
  for (const path of ['/api/overview', '/api/sessions', `/api/sessions/${detail.session.id}`, `/api/exchanges/${echo.id}`]) {
    const body = await (await api(path)).text();
    assert.equal(body.includes('upstream-secret-value'), false, `${path} does not leak the server's env`);
    assert.equal(body.includes('"upstream"'), false, `${path} does not expose the upstream config`);
  }

  // Replay: the same call, then the same call with edited arguments.
  const replay = (await (await postJson('/api/replay', { exchangeId: echo.id })).json()) as ReplayResponse;
  assert.equal(replay.replay.replayOf, echo.id);
  assert.equal(replay.replay.origin, 'replay');
  assert.equal(replay.replay.status, 'success');
  assert.ok(replay.replay.response!.includes('first call'));
  assert.equal(store.getSession(replay.sessionId)!.mode, 'replay');
  assert.equal(store.getSession(replay.sessionId)!.parentId, detail.session.id);
  assert.equal(store.getSession(replay.sessionId)!.endedAt !== null, true, 'the replay session is closed when done');

  const edited = (await (await postJson('/api/replay', { exchangeId: echo.id, params: { name: 'echo', arguments: { text: 'second take' } } })).json()) as ReplayResponse;
  assert.ok(edited.replay.response!.includes('second take'));
  assert.ok(!edited.replay.response!.includes('first call'));

  const failing = (await (await postJson('/api/replay', { exchangeId: page.items[0]!.id })).json()) as ReplayResponse;
  assert.equal(failing.replay.status, 'isError');
  assert.equal(failing.replay.error, 'boom: file not found');

  assert.equal((await postJson('/api/replay', {})).status, 400);
  assert.equal((await api('/api/replay', { method: 'POST', body: '{}' })).status, 415, 'a browser form post is not JSON');
  assert.equal((await postJson('/api/replay', { exchangeId: 'nope' })).status, 404);
  // Replays stay out of the default view but are there when asked.
  assert.equal(((await (await api('/api/exchanges?method=tools/call')).json()) as Page<ExchangeSummary>).items.length, 2);
  assert.equal(((await (await api('/api/exchanges?origin=replay&method=tools/call')).json()) as Page<ExchangeSummary>).items.length, 3);

  // Exports.
  const doc = (await (await api('/api/export?format=json')).json()) as {
    redacted: boolean;
    sessions: Record<string, unknown>[];
    exchanges: { method: string; request: { params?: { arguments?: Record<string, unknown> } } }[];
  };
  assert.equal(doc.redacted, true);
  assert.equal(doc.sessions.length, 1);
  assert.equal('upstream' in doc.sessions[0]!, false, 'server connection details are never exported');
  const exportedEcho = doc.exchanges.find((e) => e.request.params?.arguments?.text === 'first call')!;
  assert.equal(exportedEcho.method, 'tools/call');
  assert.equal(exportedEcho.request.params!.arguments!.api_key, '[REDACTED]');

  const rawDoc = (await (await api('/api/export?format=json&redact=0')).text()) as string;
  assert.ok(rawDoc.includes(SECRET), 'redaction is opt-out for people who really want the raw data');

  const md = await (await api('/api/export?format=markdown&method=tools/call')).text();
  assert.ok(md.startsWith('# MCP DevTools export'));
  assert.ok(md.includes('## fx'));
  assert.ok(md.includes('**Request**'));
  assert.ok(md.includes('panel-test 3.0.0'));
  assert.ok(!md.includes(SECRET));

  const small = await (await api('/api/export?format=json&maxBody=10')).text();
  assert.ok(small.includes('[omitted:'), 'large bodies are omitted when a limit is given');

  // Unknown routes and bad input are reported, not crashed.
  assert.equal((await api('/api/nothing')).status, 404);
  assert.equal((await api('/api/exchanges/missing')).status, 404);

  // Clearing.
  assert.equal((await postJson('/api/clear', {})).status, 400);
  const cleared = (await (await postJson('/api/clear', { sessionId: detail.session.id })).json()) as { deleted: number };
  assert.equal(cleared.deleted, 1);
  assert.equal(store.listSessions().length, 3, 'only the named session was deleted');
  assert.equal(((await (await postJson('/api/clear', { all: true })).json()) as { ok: boolean }).ok, true);
  assert.equal(store.listSessions().length, 0);
  assert.equal(((await (await api('/api/overview')).json()) as OverviewResponse).latency.count, 0);
});
