import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../../src/store/store.ts';
import { CLI, fixture, removeDir, tempDir } from '../helpers.ts';

/** Record a real session through the tap, then serve a mock from that recording. */
test('a mock server answers from a recording', async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const dbPath = join(dir, 'records.db');

  // 1. Record: an SDK client talks to the SDK fixture through the tap.
  const client = new Client({ name: 'recorder', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'run', '--no-ui', '--db', dbPath, '--', process.execPath, fixture('sdk-server.ts')],
  });
  await client.connect(transport);
  await client.listTools();
  await client.callTool({ name: 'echo', arguments: { text: 'recorded!' } });
  await client.callTool({ name: 'fail', arguments: {} });
  await transport.close();

  const reader = Store.open(dbPath);
  const recorded = reader.listSessions()[0];
  reader.close();
  assert.ok(recorded, 'the session was recorded');
  assert.equal(recorded.name, 'sdk-server');

  // 2. Mock: a fresh client talks to the mock command instead of the server.
  const mock = new Client({ name: 'mock-client', version: '1.0.0' }, { capabilities: {} });
  const mockTransport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mock', '--db', dbPath, '--session', recorded.id],
  });
  await mock.connect(mockTransport);
  try {
    assert.equal(mock.getServerVersion()?.name, 'sdk-fixture', 'the recorded initialize result is reused');

    const tools = await mock.listTools();
    assert.equal(tools.tools.length, 4);
    assert.equal(tools.tools[0]!.name, 'echo');

    // Exact arguments match the recorded call…
    const exact = (await mock.callTool({ name: 'echo', arguments: { text: 'recorded!' } })) as { content: { text: string }[] };
    assert.equal(exact.content[0]!.text, 'recorded!');
    // …and different arguments still get the latest recorded answer for that tool.
    const other = (await mock.callTool({ name: 'echo', arguments: { text: 'something else' } })) as { content: { text: string }[] };
    assert.equal(other.content[0]!.text, 'recorded!');

    const failed = (await mock.callTool({ name: 'fail', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(failed.isError, true, 'the recorded isError result is replayed as-is');
    assert.equal(failed.content[0]!.text, 'boom: file not found');

    // Anything without a recording is a JSON-RPC error, as a real server would answer.
    await assert.rejects(
      () => mock.callTool({ name: 'never-recorded', arguments: {} }),
      /nothing recorded for tools\/call never-recorded/,
    );
  } finally {
    await mockTransport.close();
  }

  // 3. `--session latest` picks the most recent recording.
  const latest = new Client({ name: 'latest', version: '1.0.0' }, { capabilities: {} });
  const latestTransport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mock', '--db', dbPath, '--session', 'latest'] });
  await latest.connect(latestTransport);
  const tools = await latest.listTools();
  await latestTransport.close();
  assert.equal(tools.tools.length, 4);
});

test('mock fails clearly when the session does not exist', async (t) => {
  const dir = tempDir();
  const store = Store.open(join(dir, 'records.db'));
  store.close();
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, [CLI, 'mock', '--db', join(dir, 'records.db'), '--session', 'missing'], {
    encoding: 'utf8',
  });
  t.assert.equal(result.status, 1);
  t.assert.match(result.stderr, /not found/);
  await removeDir(dir);
});
