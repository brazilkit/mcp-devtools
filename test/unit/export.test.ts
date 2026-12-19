import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExport } from '../../src/export/export.ts';
import { redactLooseText, redactValue, redactString } from '../../src/export/redact.ts';
import { startSession } from '../../src/record/recorder.ts';
import { Store } from '../../src/store/store.ts';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

function seeded(): { store: Store; echoId: string } {
  const store = Store.memory();
  let now = 1_700_000_000_000;
  const live = startSession(store, { id: 's1', name: 'fs', mode: 'stdio', upstream: { type: 'stdio', command: 'secret-command', env: { TOKEN: 'env-secret' } } }, { now: () => now });
  live.record('c2s', { jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name: 'c', version: '1' } } });
  now += 5;
  live.record('s2c', { jsonrpc: '2.0', id: 0, result: { serverInfo: { name: 'fs', version: '2' }, protocolVersion: '2025-06-18' } });
  now += 10;
  live.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello', api_key: SECRET } } });
  now += 25;
  live.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: `token=${SECRET}` }] } });
  now += 10;
  live.record('c2s', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fail' } });
  now += 3;
  live.record('s2c', { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'disk on fire' } });
  live.end('client disconnected');
  return { store, echoId: store.queryExchanges({ method: 'tools/call', limit: 10 }).items.find((e) => e.tool === 'echo')!.id };
}

test('redaction masks secret-looking keys and common token shapes', () => {
  const out = redactValue({
    api_key: SECRET,
    nested: { Authorization: 'Bearer abc.def', password: 'hunter2', keep: 'plain' },
    list: ['ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'],
    number: 42,
    nulled: null,
  }) as Record<string, unknown>;
  assert.equal(out['api_key'], '[REDACTED]');
  const nested = out['nested'] as Record<string, unknown>;
  assert.equal(nested['Authorization'], '[REDACTED]');
  assert.equal(nested['password'], '[REDACTED]');
  assert.equal(nested['keep'], 'plain');
  assert.deepEqual(out['list'], ['[REDACTED]', '[REDACTED]']);
  assert.equal(out['number'], 42);
  assert.equal(out['nulled'], null);
  assert.equal(redactString('token sk-abcdefghijklmnopqrstuvwxyz in prose'), 'token [REDACTED] in prose');
  assert.equal(redactLooseText('{"password": "hunter2", "x": 1}'), '{"password": "[REDACTED]", "x": 1}');
});

test('JSON export redacts by default and never includes server connection details', () => {
  const { store } = seeded();
  const result = buildExport(store, { format: 'json', filter: {}, redact: true, maxBodyBytes: 20_000 }, 1_700_000_100_000);
  assert.match(result.filename, /^mcp-devtools-.*\.json$/);
  const doc = JSON.parse(result.content);
  assert.equal(doc.format, 'mcp-devtools/export');
  assert.equal(doc.redacted, true);
  assert.equal(doc.exchanges.length, 3);
  assert.equal('upstream' in doc.sessions[0], false);
  assert.ok(!result.content.includes('secret-command'));
  assert.ok(!result.content.includes('env-secret'));
  assert.ok(!result.content.includes(SECRET));
  const echo = doc.exchanges.find((e: { tool: string }) => e.tool === 'echo');
  assert.equal(echo.request.params.arguments.api_key, '[REDACTED]');
  assert.equal(echo.response.result.content[0].text, 'token=[REDACTED]');
  const failed = doc.exchanges.find((e: { tool: string }) => e.tool === 'fail');
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'disk on fire (code -32000)');
});

test('Markdown export is readable, redacted and uses safe code fences', () => {
  const { store } = seeded();
  const result = buildExport(store, { format: 'markdown', filter: { sessionId: 's1', method: 'tools/call' }, redact: true, maxBodyBytes: 20_000 }, 1_700_000_100_000);
  assert.ok(result.content.startsWith('# MCP DevTools export'));
  assert.ok(result.content.includes('## fs'));
  assert.ok(result.content.includes('client: c 1 · server: fs 2 · protocol: 2025-06-18'));
  assert.ok(result.content.includes('**Error:** disk on fire (code -32000)'));
  assert.ok(result.content.includes('**Request**'));
  assert.ok(result.content.includes('| 1 |'), 'rows are numbered');
  assert.ok(!result.content.includes(SECRET), 'the summary row is redacted too');
  assert.ok(!result.content.includes('secret-command'));

  // A response containing backticks must not break out of its code block.
  const tick = startSession(store, { id: 's-tick', name: 'tick', mode: 'http' });
  tick.record('c2s', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'md' } });
  tick.record('s2c', { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'fenced ``` and ```` inside' }] } });
  tick.end('done');
  const fenced = buildExport(store, { format: 'markdown', filter: { sessionId: 's-tick' }, redact: true, maxBodyBytes: 20_000 }, 1);
  assert.ok(fenced.content.includes('````json\n'), 'the fence is longer than any backtick run in the body');
});

test('large bodies are omitted and row limits are reported', () => {
  const { store } = seeded();
  const big = startSession(store, { id: 's-big', name: 'fs', mode: 'http' });
  big.record('c2s', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'dump', arguments: { blob: 'x'.repeat(5000) } } });
  big.record('s2c', { jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'y'.repeat(5000) }] } });
  big.end('done');

  const result = buildExport(store, { format: 'json', filter: {}, redact: false, maxBodyBytes: 600 }, 1_700_000_100_000);
  const doc = JSON.parse(result.content);
  const dump = doc.exchanges.find((e: { tool: string }) => e.tool === 'dump');
  assert.match(String(dump.request), /^\[omitted: \d+ bytes\]$/, 'bodies above the limit are replaced by a note');
  assert.match(String(dump.response), /^\[omitted: \d+ bytes\]$/);
  assert.equal(doc.redacted, false);
  assert.ok(result.content.includes(SECRET), 'small bodies are kept verbatim when redaction is off');
  assert.ok(!result.content.includes('secret-command'));

  const limited = buildExport(store, { format: 'json', filter: {}, redact: true, maxBodyBytes: 20_000, maxRows: 2 }, 1);
  assert.equal(limited.rows, 2);
  assert.equal(limited.truncated, true);
});

test('exports honour filters', () => {
  const { store } = seeded();
  const result = buildExport(store, { format: 'json', filter: { status: 'error' }, redact: true, maxBodyBytes: 20_000 }, 1);
  const doc = JSON.parse(result.content);
  assert.equal(doc.exchanges.length, 1);
  assert.equal(doc.exchanges[0].tool, 'fail');
});
