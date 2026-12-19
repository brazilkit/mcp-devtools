import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionRecorder, startSession } from '../../src/record/recorder.ts';
import { Store } from '../../src/store/store.ts';
import type { ExchangeRow } from '../../src/store/types.ts';

function call(store: Store, rec: SessionRecorder, id: number, tool: string, ok = true, at = Date.now()): ExchangeRow {
  rec.record('c2s', { jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: { n: id } } });
  rec.record(
    's2c',
    ok
      ? { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `ok ${id}` }] } }
      : { jsonrpc: '2.0', id, error: { code: -1, message: `boom ${id}` } },
  );
  return store.getExchange([...store.queryExchanges({ limit: 1 }).items][0]!.id)!;
}

test('exchanges round-trip through SQLite', () => {
  const store = Store.memory();
  const rec = startSession(store, { id: 's1', name: 'fs', mode: 'http', upstream: { type: 'stdio', command: 'x' } });
  const before = store.queryExchanges({ limit: 10 }).items[0];
  assert.equal(before, undefined);

  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  const pending = store.queryExchanges({ limit: 10 }).items[0]!;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.sessionMode, 'http');

  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'hi' }] } });
  const page = store.queryExchanges({ limit: 10 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]!.status, 'success');
  assert.equal(page.items[0]!.resultPreview, 'hi');
  assert.equal(page.next, null);

  const full = store.getExchange(page.items[0]!.id)!;
  assert.equal(full.request, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"a":1}}}');
  assert.ok(full.response!.includes('"hi"'));
});

test('filters narrow by server, status, method and text', () => {
  const store = Store.memory();
  const a = startSession(store, { id: 'a', name: 'alpha', mode: 'stdio' });
  call(store, a, 1, 'read_file');
  call(store, a, 2, 'write_file', false);
  const b = startSession(store, { id: 'b', name: 'beta', mode: 'http' });
  call(store, b, 1, 'search');

  const all = store.queryExchanges({ limit: 10 }).items;
  assert.deepEqual(all.map((e) => e.sessionName), ['beta', 'alpha', 'alpha']);

  assert.equal(store.queryExchanges({ name: 'alpha', limit: 10 }).items.length, 2);
  assert.equal(store.queryExchanges({ sessionId: 'b', limit: 10 }).items[0]!.tool, 'search');
  const failed = store.queryExchanges({ status: 'error', limit: 10 }).items;
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.tool, 'write_file');
  assert.equal(store.queryExchanges({ status: 'ok', name: 'alpha', limit: 10 }).items[0]!.tool, 'read_file');
  assert.equal(store.queryExchanges({ q: 'boom 2', limit: 10 }).items[0]!.tool, 'write_file');
  assert.equal(store.queryExchanges({ q: 'sear', limit: 10 }).items.length, 1);
  assert.equal(store.queryExchanges({ method: 'tools/list', limit: 10 }).items.length, 0);
});

test('keyset pagination is stable', () => {
  const store = Store.memory();
  const rec = startSession(store, { id: 's', name: 'p', mode: 'stdio' });
  for (let i = 1; i <= 25; i++) {
    call(store, rec, i, `t${i}`);
  }
  const seen: string[] = [];
  let cursor: { ts: number; id: string } | undefined = undefined;
  for (let page = 0; page < 10; page++) {
    const result = store.queryExchanges({ limit: 10, before: cursor });
    seen.push(...result.items.map((e) => e.tool!));
    cursor = result.next ?? undefined;
    if (!cursor) {
      break;
    }
  }
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
});

test('replays are hidden from the default view but included on request', () => {
  const store = Store.memory();
  const live = startSession(store, { id: 'l', name: 'srv', mode: 'stdio' });
  call(store, live, 1, 'echo');
  const replay = startSession(store, { id: 'r', name: 'srv', mode: 'replay', parentId: 'l' });
  replay.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo' } }, { replayOf: 'orig' });
  replay.record('s2c', { jsonrpc: '2.0', id: 1, result: {} });

  const defaultView = store.queryExchanges({ limit: 10 }).items;
  assert.equal(defaultView.length, 1);
  assert.equal(defaultView[0]!.origin, 'live');
  const replays = store.queryExchanges({ origin: 'replay', limit: 10 }).items;
  assert.equal(replays.length, 1);
  assert.equal(replays[0]!.replayOf, 'orig');
  assert.equal(replays[0]!.sessionMode, 'replay');
  assert.equal(store.queryExchanges({ origin: 'all', limit: 10 }).items.length, 2);
});

test('the change feed reports new and updated rows', () => {
  const store = Store.memory();
  let seq = store.currentSeq();
  const rec = startSession(store, { id: 's', name: 'c', mode: 'stdio' });
  let batch = store.changesSince(seq);
  assert.equal(batch.seq > seq, true);
  assert.deepEqual(batch.counts, { exchange: 0, event: 0, session: 1 });
  seq = batch.seq;

  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } });
  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: {} });
  rec.record('c2s', { jsonrpc: '2.0', method: 'notifications/initialized' });
  batch = store.changesSince(seq);
  // pending + finalized count as two change rows
  assert.deepEqual(batch.counts, { exchange: 2, event: 1, session: 0 });
  assert.equal(batch.exchangeIds.length, 1);
  assert.deepEqual(batch.sessionIds, ['s']);
  assert.equal(store.changesSince(batch.seq).counts.exchange, 0);
});

test('latency statistics cover tool calls only', () => {
  const store = Store.memory();
  let now = 1_000;
  const rec = startSession(store, { id: 's', name: 'lat', mode: 'stdio' }, { now: () => now });
  for (const ms of [10, 20, 30, 40, 100, 500]) {
    rec.record('c2s', { jsonrpc: '2.0', id: ms, method: 'tools/call', params: { name: 't' } });
    now += ms;
    rec.record('s2c', { jsonrpc: '2.0', id: ms, result: {} });
    now += 1;
  }
  rec.record('c2s', { jsonrpc: '2.0', id: 999, method: 'tools/list' });
  now += 9999;
  rec.record('s2c', { jsonrpc: '2.0', id: 999, result: { tools: [] } });

  const stat = store.latency({ name: 'lat' });
  assert.equal(stat.count, 6);
  assert.equal(stat.p50, 30);
  assert.equal(stat.p95, 500);
  assert.equal(stat.max, 500);
  assert.equal(stat.avg, 116.66666666666667);
});

test('server stats and session lists aggregate per server', () => {
  const store = Store.memory();
  const a = startSession(store, { id: 'a1', name: 'alpha', mode: 'stdio' });
  call(store, a, 1, 'x');
  call(store, a, 2, 'y', false);
  startSession(store, { id: 'a2', name: 'alpha', mode: 'stdio' });
  const b = startSession(store, { id: 'b1', name: 'beta', mode: 'http' });
  call(store, b, 1, 'z');

  const stats = store.serverStats();
  assert.deepEqual(
    stats
      .map((s) => [s.name, s.sessions, s.liveSessions, s.calls, s.errors])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    [
      ['alpha', 2, 2, 2, 1],
      ['beta', 1, 1, 1, 0],
    ],
  );
  const sessions = store.listSessions();
  assert.equal(sessions.length, 3);
  assert.equal(sessions.find((s) => s.id === 'a1')!.errors, 1);
  assert.equal(sessions.find((s) => s.id === 'a2')!.calls, 0);
});

test('pruning drops old sessions and cascades to their rows', () => {
  const store = Store.memory();
  const old = startSession(store, { id: 'old', name: 'old', mode: 'stdio', startedAt: 1 });
  call(store, old, 1, 'x');
  old.end('done');
  store.updateSession('old', { endedAt: 10 });
  const fresh = startSession(store, { id: 'fresh', name: 'fresh', mode: 'stdio', startedAt: 1e12 });
  call(store, fresh, 1, 'y');

  assert.equal(store.prune(1000), 1);
  assert.equal(store.getSession('old'), null);
  const remaining = store.queryExchanges({ origin: 'all', limit: 10 }).items;
  assert.deepEqual(remaining.map((e) => [e.tool, e.sessionId]), [['y', 'fresh']]);
});

/** Windows can refuse to delete a WAL database for a few ms after close. */
async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 20 || (err as NodeJS.ErrnoException).code !== 'EPERM') {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

test('a file-backed store reopens with its data and supports two writers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-devtools-'));
  const path = join(dir, 'nested', 'records.db');
  try {
    const one = Store.open(path);
    const rec = startSession(one, { id: 's', name: 'disk', mode: 'stdio' });
    call(one, rec, 1, 'x');
    one.close();

    const a = Store.open(path);
    const b = Store.open(path);
    // Two proxy processes writing the same file.
    call(b, startSession(b, { id: 'b', name: 'disk', mode: 'stdio' }), 2, 'y');
    call(a, startSession(a, { id: 'c', name: 'disk', mode: 'stdio' }), 3, 'z');
    assert.deepEqual(a.queryExchanges({ limit: 10 }).items.map((e) => e.tool), ['z', 'y', 'x']);
    assert.equal(b.queryExchanges({ limit: 10 }).items.length, 3);
    a.clearAll();
    assert.equal(b.queryExchanges({ limit: 10 }).items.length, 0);
    a.close();
    b.close();
  } finally {
    await removeDir(dir);
  }
});

test('findRecordedResponse prefers an exact params match', () => {
  const store = Store.memory();
  const rec = startSession(store, { id: 's', name: 'm', mode: 'stdio' });
  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'first' }] } });
  rec.record('c2s', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { a: 2 } } });
  rec.record('s2c', { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'second' }] } });

  const exact = store.findRecordedResponse('s', 'tools/call', { name: 'echo', arguments: { a: 1 } }, 'echo')!;
  assert.ok(exact.response!.includes('first'));
  const fallback = store.findRecordedResponse('s', 'tools/call', { name: 'echo', arguments: { a: 99 } }, 'echo')!;
  assert.ok(fallback.response!.includes('second'));
  assert.equal(store.findRecordedResponse('s', 'tools/call', { name: 'nope' }, 'nope'), null);
  assert.equal(store.latestRequest('s', 'tools/call', 'echo')!.rpcId, '2');
});
