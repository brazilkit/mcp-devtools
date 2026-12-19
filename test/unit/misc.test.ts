import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../../src/cli/args.ts';
import { deriveServerName, inferLevel } from '../../src/proxy/stdio.ts';
import { validateServerName } from '../../src/proxy/hub.ts';
import { ulid } from '../../src/util/ids.ts';
import { classifyMessage, rpcKey, targetOf } from '../../src/util/jsonrpc.ts';
import { errorSummary, statusOf, summarizeResult } from '../../src/record/summarize.ts';

test('arguments are parsed into a command, flags and positionals', () => {
  const run = parseArgs(['run', '--no-ui', '--db', 'x.db', '--name=fs', '--', 'npx', '-y', 'server']);
  assert.equal(run.command, 'run');
  assert.deepEqual(run.flags, { 'no-ui': true, db: 'x.db', name: 'fs' });
  assert.deepEqual(run.positionals, ['npx', '-y', 'server']);

  const noArgs = parseArgs([]);
  assert.equal(noArgs.command, null);
  assert.deepEqual(noArgs.positionals, []);

  const shorthand = parseArgs(['npx', '-y', 'server']);
  assert.equal(shorthand.command, null, 'unknown leading words are the shorthand for run');
  assert.deepEqual(shorthand.positionals, ['npx', '-y', 'server']);

  assert.throws(() => parseArgs(['run', '--db']), /needs a value/);
  assert.equal(parseArgs(['list', '--version']).flags['version'], true);
  assert.equal(parseArgs(['-h']).flags['help'], true);
});

test('server names are derived from launch commands', () => {
  assert.equal(deriveServerName('npx', ['-y', '@modelcontextprotocol/server-filesystem', '.']), 'server-filesystem');
  assert.equal(deriveServerName('npx.cmd', ['-y', 'some-server@1.2.3']), 'some-server');
  assert.equal(deriveServerName('uvx', ['--from', 'git+https://github.com/oraios/serena', 'serena', 'start-mcp-server']), 'serena');
  assert.equal(deriveServerName('python', ['-m', 'my_mcp.server']), 'my_mcp.server');
  assert.equal(deriveServerName('node', ['dist/index.js']), 'index');
  assert.equal(deriveServerName('weird!!', []), 'weird');
});

test('reserved server names are refused and valid ones accepted', () => {
  assert.throws(() => validateServerName('api'), /not a usable server name/);
  assert.throws(() => validateServerName('a/b'), /not a usable server name/);
  assert.throws(() => validateServerName(''), /not a usable server name/);
  assert.doesNotThrow(() => validateServerName('fs-2.x_y'));
});

test('ids are unique, sortable and monotonic within a millisecond', () => {
  const a = ulid(1000);
  const b = ulid(1000);
  const c = ulid(1001);
  assert.equal(a.length, 26);
  assert.notEqual(a, b);
  assert.ok(a < b, 'same-millisecond ids keep increasing');
  assert.ok(b < c);
  assert.match(ulid(0), /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

test('JSON-RPC helpers classify messages and summarise results', () => {
  assert.deepEqual(classifyMessage({ jsonrpc: '2.0', id: 1, method: 'x' }), { kind: 'request', id: 1, method: 'x' });
  assert.deepEqual(classifyMessage({ jsonrpc: '2.0', method: 'n' }), { kind: 'notification', method: 'n' });
  assert.deepEqual(classifyMessage({ jsonrpc: '2.0', id: 1, result: {} }), { kind: 'response', id: 1, isError: false });
  assert.deepEqual(classifyMessage('junk'), { kind: 'invalid' });
  assert.notEqual(rpcKey(1), rpcKey('1'));
  assert.equal(targetOf('tools/call', { name: 'echo' }), 'echo');
  assert.equal(targetOf('resources/read', { uri: 'file:///a' }), 'file:///a');

  assert.equal(statusOf({ error: { code: 1 } }, 'tools/call'), 'error');
  assert.equal(statusOf({ result: { isError: true } }, 'tools/call'), 'isError');
  assert.equal(statusOf({ result: { isError: true } }, 'other'), 'success', 'isError only means failure for tool calls');
  assert.equal(errorSummary({ result: { isError: true, content: [{ type: 'text', text: 'nope' }] } }, 'tools/call'), 'nope');
  assert.equal(
    summarizeResult({ result: { content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'resource', resource: { uri: 'file:///x' } }] } }),
    'a [image image/png 3 B] [resource file:///x]',
  );
  assert.equal(inferLevel('something bad happened'), 'info');
  assert.equal(inferLevel('ERROR: nope'), 'error');
});
