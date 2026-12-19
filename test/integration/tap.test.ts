import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../../src/store/store.ts';
import { CLI, RawStdioClient, fixture, removeDir, tempDir } from '../helpers.ts';

function tapArgs(dbPath: string, server: string[]): string[] {
  return [CLI, 'run', '--no-ui', '--db', dbPath, '--', ...server];
}

test('the tap records an SDK client talking to an SDK server over stdio', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const client = new Client({ name: 'tap-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: tapArgs(dbPath, [process.execPath, fixture('sdk-server.ts')]),
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 4);

    const echo = (await client.callTool({ name: 'echo', arguments: { text: 'hi' } })) as { content: { text: string }[] };
    assert.equal(echo.content[0]!.text, 'hi');
    const fail = (await client.callTool({ name: 'fail', arguments: {} })) as { isError?: boolean };
    assert.equal(fail.isError, true);
  } finally {
    await transport.close();
  }

  const store = Store.open(dbPath);
  try {
    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    // Derived from `node …/sdk-server.ts`.
    assert.equal(sessions[0]!.name, 'sdk-server');
    assert.equal(sessions[0]!.mode, 'stdio');
    assert.equal(sessions[0]!.client, 'tap-test 1.0.0');
    assert.equal(sessions[0]!.server, 'sdk-fixture 1.2.3');
    assert.ok(sessions[0]!.protocolVersion);

    const calls = store.queryExchanges({ method: 'tools/call', limit: 50 }).items;
    assert.deepEqual(
      calls.map((c) => [c.tool, c.status]).sort(),
      [
        ['echo', 'success'],
        ['fail', 'isError'],
      ],
    );
    const failed = calls.find((c) => c.tool === 'fail')!;
    assert.equal(failed.error, 'boom: file not found');
    assert.equal(failed.direction, 'c2s');
    assert.ok(store.queryExchanges({ method: 'tools/list', limit: 50 }).items[0]!.resultPreview!.includes('echo'));

    const events = store.listEvents({ sessionId: sessions[0]!.id, limit: 50 }).items;
    assert.ok(events.some((e) => e.kind === 'stderr' && e.data.includes('sdk-fixture ready')), 'server stderr is captured');
    assert.ok(events.some((e) => e.kind === 'notification' && e.method === 'notifications/initialized'));
  } finally {
    store.close();
    await removeDir(dir);
  }
});

test('the tap is transparent: unknown methods and unknown fields pass through untouched', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const tap = new RawStdioClient(process.execPath, tapArgs(dbPath, [process.execPath, fixture('raw-echo-server.ts')]));
  try {
    const weird = {
      jsonrpc: '2.0',
      id: 'weird-1',
      method: 'custom/unknown',
      params: { a: 1, nested: { deep: [1, 2, { x: null }] } },
      extraTopLevelField: { kept: true },
    };
    tap.send(weird);
    const reply = (await tap.next()) as { id: string; result: { echo: unknown } };
    // The server echoed the request it received: it must be exactly what was sent.
    assert.deepEqual(reply.result.echo, weird);
    assert.equal(reply.id, 'weird-1');

    tap.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    tap.send({ jsonrpc: '2.0', id: 2, method: 'slow', params: { ms: 120 } });
    const started = Date.now();
    await tap.next();
    assert.ok(Date.now() - started >= 100, 'the reply is only delivered when the server answers');

    // Close stdin like a client shutting down: the server sees EOF and exits.
    tap.endInput();
    const exit = await tap.exit();
    assert.equal(exit.code, 0, 'the tap exits with the server exit code');
  } finally {
    tap.kill();
  }

  const store = Store.open(dbPath);
  try {
    const [session] = store.listSessions();
    assert.ok(session, 'a session was recorded');
    assert.equal(session.name, 'raw-echo-server');
    assert.ok(session.endedAt !== null, 'the session is closed when the tap ends');
    assert.match(session.endReason ?? '', /exited with code 0/);
    const slow = store.queryExchanges({ method: 'slow', limit: 50 }).items[0]!;
    assert.equal(slow.status, 'success');
    assert.ok(slow.durationMs! >= 100, `measured ${slow.durationMs} ms`);
    assert.ok(store.listEvents({ sessionId: session.id, limit: 20 }).items.some((e) => e.method === 'notifications/initialized'));
  } finally {
    store.close();
    await removeDir(dir);
  }
});

test('a crashing server aborts pending requests and the tap exits with its code', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const tap = new RawStdioClient(process.execPath, tapArgs(dbPath, [process.execPath, fixture('raw-echo-server.ts')]));
  try {
    tap.send({ jsonrpc: '2.0', id: 7, method: 'crash' });
    const exit = await tap.exit();
    assert.equal(exit.code, 3, 'the server exit code is propagated to the client');
  } finally {
    tap.kill();
  }

  const store = Store.open(dbPath);
  try {
    const [session] = store.listSessions();
    assert.match(session!.endReason ?? '', /code 3/);
    const crash = store.queryExchanges({ method: 'crash', limit: 50 }).items[0]!;
    assert.equal(crash.status, 'aborted');
    assert.match(crash.error ?? '', /code 3/);
  } finally {
    store.close();
    await removeDir(dir);
  }
});

test('non-JSON output on stdout is captured as a loud raw event', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const tap = new RawStdioClient(process.execPath, tapArgs(dbPath, [process.execPath, fixture('noisy-server.ts')]));
  try {
    tap.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const reply = (await tap.next()) as { result: { ok: boolean } };
    assert.equal(reply.result.ok, true);
    await new Promise((r) => setTimeout(r, 150)); // let the delayed stray line arrive
    tap.endInput();
    await tap.exit();
  } finally {
    tap.kill();
  }

  const store = Store.open(dbPath);
  try {
    const [session] = store.listSessions();
    const raw = store.listEvents({ sessionId: session!.id, limit: 20, kinds: ['raw'] }).items;
    assert.equal(raw.length, 2, `expected both stray lines, got ${JSON.stringify(raw.map((r) => r.data))}`);
    assert.ok(raw.every((r) => r.level === 'error' && r.direction === 's2c'));
    assert.ok(raw.some((r) => r.data.includes('hello from console.log')));
  } finally {
    store.close();
    await removeDir(dir);
  }
});

test('`mcp-devtools <server cmd>` is a shorthand for `run -- <server cmd>`', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const tap = new RawStdioClient(process.execPath, [CLI, process.execPath, fixture('raw-echo-server.ts')], {
    MCP_DEVTOOLS_DB: dbPath,
    MCP_DEVTOOLS_NAME: 'shorthand',
  });
  try {
    tap.send({ jsonrpc: '2.0', id: 1, method: 'x' });
    await tap.next();
    tap.endInput();
    await tap.exit();
  } finally {
    tap.kill();
  }
  const store = Store.open(dbPath);
  try {
    const [session] = store.listSessions();
    assert.equal(session!.name, 'shorthand');
  } finally {
    store.close();
    await removeDir(dir);
  }
});

test('a server that cannot be started is named as such, not as an exit code', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'records.db');
  const run = (server: string[]): Promise<{ code: number | null; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, tapArgs(dbPath, server));
      let stderr = '';
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdin!.end();
      child.on('close', (code) => resolve({ code, stderr }));
    });
  try {
    // How the mistake looks when a client's form is filled in: two paths in one argument.
    const merged = await run([`${process.execPath} ${fixture('sdk-server.ts')}`]);
    assert.match(merged.stderr, /cannot start server: ".*" was not found \(it contains spaces: if it is several words/);
    const store = Store.open(dbPath);
    const [session] = store.listSessions();
    store.close();
    assert.match(session!.endReason!, /server could not be started \(".*" was not found \(it contains spaces/);

    const missing = await run(['definitely-not-a-command']);
    assert.match(missing.stderr, /cannot start server: "definitely-not-a-command" was not found/);
  } finally {
    await removeDir(dir);
  }
});
