import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionRecorder, startSession, type RecorderSink } from '../../src/record/recorder.ts';
import type { EventRow, ExchangeRow, SessionRow } from '../../src/store/types.ts';

class MemorySink implements RecorderSink {
  sessions = new Map<string, SessionRow>();
  exchanges = new Map<string, ExchangeRow>();
  events: EventRow[] = [];

  createSession(row: SessionRow): void {
    this.sessions.set(row.id, row);
  }
  upsertExchange(row: ExchangeRow): void {
    this.exchanges.set(row.id, { ...row });
  }
  insertEvent(row: EventRow): void {
    this.events.push(row);
  }
  updateSession(id: string, patch: Partial<SessionRow>): void {
    Object.assign(this.sessions.get(id)!, patch);
  }
}

function setup(maxBodyBytes?: number): { sink: MemorySink; rec: SessionRecorder; tick: () => number } {
  const sink = new MemorySink();
  let now = 1_000_000;
  const clock = (): number => now;
  const rec = startSession(sink, { id: 'sess-1', name: 'fs', mode: 'stdio' }, { now: clock, maxBodyBytes });
  return {
    sink,
    rec,
    tick: () => {
      now += 25;
      return now;
    },
  };
}

const onlyExchange = (sink: MemorySink): ExchangeRow => {
  assert.equal(sink.exchanges.size, 1);
  return [...sink.exchanges.values()][0]!;
};

test('pairs a request with its response and records the duration', () => {
  const { sink, rec, tick } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } });
  const pending = onlyExchange(sink);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.tool, 'echo');
  assert.equal(pending.preview, '{"name":"echo","arguments":{"a":1}}');
  assert.equal(pending.direction, 'c2s');

  tick();
  tick();
  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'hello' }] } });
  const done = onlyExchange(sink);
  assert.equal(done.status, 'success');
  assert.equal(done.durationMs, 50);
  assert.equal(done.resultPreview, 'hello');
  assert.equal(rec.pendingCount, 0);
});

test('tool results flagged isError are reported with their first text block', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'boom' } });
  rec.record('s2c', {
    jsonrpc: '2.0',
    id: 'a',
    result: { isError: true, content: [{ type: 'text', text: 'File not found: x.ts' }] },
  });
  const row = onlyExchange(sink);
  assert.equal(row.status, 'isError');
  assert.equal(row.error, 'File not found: x.ts');
});

test('JSON-RPC errors capture message and code', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x' } });
  rec.record('s2c', { jsonrpc: '2.0', id: 7, error: { code: -32602, message: 'Invalid arguments' } });
  const row = onlyExchange(sink);
  assert.equal(row.status, 'error');
  assert.equal(row.error, 'Invalid arguments (code -32602)');
});

test('server-initiated requests pair with the client response', () => {
  const { sink, rec } = setup();
  rec.record('s2c', { jsonrpc: '2.0', id: 3, method: 'sampling/createMessage', params: {} });
  rec.record('c2s', { jsonrpc: '2.0', id: 3, result: { role: 'assistant', content: { type: 'text', text: 'hi' } } });
  const row = onlyExchange(sink);
  assert.equal(row.direction, 's2c');
  assert.equal(row.method, 'sampling/createMessage');
  assert.equal(row.status, 'success');
});

test('notifications become events, not exchanges', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', method: 'notifications/initialized' });
  rec.record('s2c', { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  assert.equal(sink.exchanges.size, 0);
  assert.equal(sink.events.length, 2);
  assert.equal(sink.events[0]!.kind, 'notification');
  assert.equal(sink.events[1]!.direction, 's2c');
  assert.equal(sink.events[1]!.method, 'notifications/tools/list_changed');
});

test('a response without a request is logged as an orphan', () => {
  const { sink, rec } = setup();
  rec.record('s2c', { jsonrpc: '2.0', id: 99, result: {} });
  assert.equal(sink.exchanges.size, 0);
  assert.equal(sink.events[0]!.kind, 'orphan');
});

test('ending the session aborts unanswered requests', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } });
  rec.end('server exited with code 1');
  const row = onlyExchange(sink);
  assert.equal(row.status, 'aborted');
  assert.equal(row.error, 'server exited with code 1');
  assert.equal(sink.sessions.get('sess-1')!.endReason, 'server exited with code 1');
  assert.ok(sink.sessions.get('sess-1')!.endedAt);
});

test('batches are flattened into individual exchanges', () => {
  const { sink, rec } = setup();
  rec.record('c2s', [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a' } },
  ]);
  assert.equal(sink.exchanges.size, 2);
  rec.record('s2c', [
    { jsonrpc: '2.0', id: 2, result: { content: [] } },
    { jsonrpc: '2.0', id: 1, result: { tools: [] } },
  ]);
  assert.equal(rec.pendingCount, 0);
  assert.ok([...sink.exchanges.values()].every((e) => e.status === 'success'));
});

test('number and string ids are distinct', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'a' });
  rec.record('c2s', { jsonrpc: '2.0', id: '1', method: 'b' });
  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: {} });
  const rows = [...sink.exchanges.values()];
  assert.equal(rows.find((r) => r.method === 'a')!.status, 'success');
  assert.equal(rows.find((r) => r.method === 'b')!.status, 'pending');
});

test('large bodies are truncated and flagged', () => {
  const { sink, rec } = setup(1024);
  const big = 'x'.repeat(5000);
  rec.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'big', arguments: { big } } });
  rec.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: big }] } });
  const row = onlyExchange(sink);
  assert.equal(row.truncated, 3);
  assert.ok(row.requestBytes > 5000);
  assert.ok(row.request.length < 2000);
  assert.ok(row.response!.includes('truncated by mcp-devtools'));
});

test('initialize captures client and server info', () => {
  const { sink, rec } = setup();
  rec.record('c2s', {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cursor', version: '1.0' } },
  });
  assert.equal(sink.sessions.get('sess-1')!.client, 'cursor 1.0');
  rec.record('s2c', {
    jsonrpc: '2.0',
    id: 0,
    result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fs', version: '2.1' } },
  });
  assert.equal(sink.sessions.get('sess-1')!.server, 'fs 2.1');
  assert.equal(sink.sessions.get('sess-1')!.protocolVersion, '2025-06-18');
});

test('raw lines and non-JSON-RPC messages are recorded as raw events', () => {
  const { sink, rec } = setup();
  rec.record('s2c', 'this is not json');
  rec.record('s2c', { hello: 'world' });
  assert.equal(sink.events.length, 2);
  assert.ok(sink.events.every((e) => e.kind === 'raw' && e.level === 'error'));
  assert.equal(sink.events[0]!.data, 'this is not json');
});

test('reusing a request id before its response marks the first as an error', () => {
  const { sink, rec } = setup();
  rec.record('c2s', { jsonrpc: '2.0', id: 5, method: 'a' });
  rec.record('c2s', { jsonrpc: '2.0', id: 5, method: 'b' });
  const rows = [...sink.exchanges.values()];
  assert.equal(rows.find((r) => r.method === 'a')!.status, 'error');
  assert.equal(rows.find((r) => r.method === 'b')!.status, 'pending');
});
