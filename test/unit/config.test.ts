import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLIENT_PRESETS, buildUseSnippet, findPreset, readServerConfig } from '../../src/config/clients.ts';
import { ConfigError, loadConfig, parseServerDefinition } from '../../src/config/load.ts';
import { removeDir } from '../helpers.ts';

test('server definitions accept both this tool shape and the common client shape', () => {
  assert.deepEqual(parseServerDefinition('fs', { command: 'npx', args: ['-y', 'x'], env: { A: '1' }, cwd: '/tmp' }), {
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'x'],
    env: { A: '1' },
    cwd: '/tmp',
  });
  assert.deepEqual(parseServerDefinition('remote', { url: 'https://example.com/mcp' }), { type: 'http', url: 'https://example.com/mcp' });
  assert.deepEqual(parseServerDefinition('legacy', { type: 'sse', url: 'https://example.com/sse' }), { type: 'sse', url: 'https://example.com/sse' });
  assert.equal(parseServerDefinition('off', { command: 'x', disabled: true }), null);
  assert.throws(() => parseServerDefinition('bad', {}), /needs either "command" [(]stdio[)]/);
  assert.throws(() => parseServerDefinition('bad', 'x'), /must be an object/);
});

test('${env:VAR} references are expanded from the environment', () => {
  process.env['MCP_DEVTOOLS_TEST_TOKEN'] = 'tok-123';
  try {
    const def = parseServerDefinition('api', {
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${env:MCP_DEVTOOLS_TEST_TOKEN}' },
    }) as { headers: Record<string, string> };
    assert.equal(def.headers['Authorization'], 'Bearer tok-123');
    const missing = parseServerDefinition('y', { command: 'x', args: ['${env:NOPE_NOT_SET}', '${env:NOPE_NOT_SET:-fallback}'] }) as { args: string[] };
    assert.deepEqual(missing.args, ['', 'fallback']);
  } finally {
    delete process.env['MCP_DEVTOOLS_TEST_TOKEN'];
  }
});

test('config files are loaded and validated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-devtools-cfg-'));
  try {
    const good = join(dir, 'good.json');
    writeFileSync(
      good,
      JSON.stringify({
        port: 9300,
        retentionDays: 7,
        mcpServers: { alpha: { command: 'a' }, beta: { url: 'http://127.0.0.1:1/mcp' }, skip: { command: 's', disabled: true } },
      }),
    );
    const loaded = loadConfig({ path: good });
    assert.equal(loaded.config.port, 9300);
    assert.equal(loaded.config.retentionDays, 7);
    assert.deepEqual(Object.keys(loaded.config.servers), ['alpha', 'beta']);
    assert.equal(loaded.sources[0], good);

    assert.throws(() => loadConfig({ path: join(dir, 'missing.json') }), /not found/);
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ nope');
    assert.throws(() => loadConfig({ path: broken }), ConfigError);
    const badServer = join(dir, 'bad-server.json');
    writeFileSync(badServer, JSON.stringify({ servers: { x: { what: true } } }));
    assert.throws(() => loadConfig({ path: badServer }), /server "x" needs either/);
    const badPort = join(dir, 'bad-port.json');
    writeFileSync(badPort, JSON.stringify({ port: 99999, servers: {} }));
    assert.throws(() => loadConfig({ path: badPort }), /valid port/);
  } finally {
    await removeDir(dir);
  }
});

test('project config files are layered, with the local file winning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-devtools-layers-'));
  try {
    writeFileSync(join(dir, '.mcp-devtools.json'), JSON.stringify({ port: 9300, servers: { shared: { command: 'dot' }, onlyDot: { command: 'a' } } }));
    writeFileSync(join(dir, 'mcp-devtools.config.json'), JSON.stringify({ servers: { shared: { command: 'plain' }, onlyPlain: { command: 'b' } } }));
    writeFileSync(join(dir, 'mcp-devtools.config.local.json'), JSON.stringify({ port: 9400, servers: { shared: { command: 'local' } } }));

    const loaded = loadConfig({ cwd: dir });
    // A global file may exist on the machine running the tests; only the project layers matter here.
    const project = loaded.sources.filter((file) => file.startsWith(dir));
    assert.deepEqual(
      project.map((file) => file.slice(dir.length + 1)),
      ['.mcp-devtools.json', 'mcp-devtools.config.json', 'mcp-devtools.config.local.json'],
    );
    assert.equal(loaded.config.port, 9400, 'the highest-precedence file sets the port');
    assert.deepEqual(loaded.config.servers, {
      shared: { type: 'stdio', command: 'local' },
      onlyDot: { type: 'stdio', command: 'a' },
      onlyPlain: { type: 'stdio', command: 'b' },
    });

    const elsewhere = loadConfig({ cwd: join(dir, 'no-such-dir') });
    assert.equal(elsewhere.sources.some((file) => file.startsWith(dir)), false);
  } finally {
    await removeDir(dir);
  }
});

test('client configs are read from mcpServers or servers containers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-devtools-client-'));
  try {
    const cursor = join(dir, 'mcp.json');
    writeFileSync(cursor, JSON.stringify({ mcpServers: { one: { command: 'a' }, two: { command: 'b' } } }));
    assert.deepEqual(readServerConfig(cursor).entries.map((e) => e.name), ['one', 'two']);

    const vscode = join(dir, 'vscode.json');
    writeFileSync(
      vscode,
      JSON.stringify({ servers: { http: { type: 'http', url: 'http://127.0.0.1:2/mcp' }, broken: {}, off: { command: 'c', disabled: true } } }),
    );
    const result = readServerConfig(vscode);
    assert.deepEqual(result.entries.map((e) => e.definition.type), ['http']);
    assert.equal(result.skipped.length, 2);

    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '{}');
    assert.throws(() => readServerConfig(empty), /no "mcpServers", "servers" or "mcp.servers" object/);
  } finally {
    await removeDir(dir);
  }
});

test('nested ZCode configs are read and unknown entry settings are carried on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-devtools-zcode-'));
  try {
    // The shape of ~/.zcode/cli/config.json: the servers sit under "mcp", next to other settings.
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        plugins: { official: true },
        mcp: {
          servers: {
            remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' } },
            slow: { type: 'stdio', command: 'tool.exe', args: ['serve'], timeoutMs: 60000 },
          },
        },
      }),
    );
    const result = readServerConfig(file);
    assert.deepEqual(result.entries.map((e) => e.name), ['remote', 'slow']);
    assert.deepEqual(result.entries[0]!.extra, undefined, 'a fully understood entry carries nothing extra');
    assert.deepEqual(result.entries[1]!.extra, { timeoutMs: 60000 });

    const zcode = findPreset('zcode')!;
    const http = JSON.parse(buildUseSnippet(result.entries, zcode, { mode: 'http', port: 9223, bin: [] }));
    assert.deepEqual(http, {
      mcp: {
        servers: {
          remote: { type: 'http', url: 'http://127.0.0.1:9223/remote/mcp' },
          slow: { type: 'http', url: 'http://127.0.0.1:9223/slow/mcp', timeoutMs: 60000 },
        },
      },
    });

    const wrapped = JSON.parse(buildUseSnippet(result.entries, zcode, { mode: 'stdio', port: 9223, bin: ['mcp-devtools'] }));
    assert.deepEqual(wrapped.mcp.servers, {
      remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' } },
      slow: { type: 'stdio', command: 'mcp-devtools', args: ['run', '--name', 'slow', '--', 'tool.exe', 'serve'], timeoutMs: 60000 },
    });

    // ZCode is looked up where it keeps its config, not only in the compatibility fallback.
    const zcodePaths = zcode.paths({ cwd: '/work/project', home: '/home/me', appData: undefined }).map((p) => p.replace(/\\/g, '/'));
    assert.equal(zcodePaths[0], '/home/me/.zcode/cli/config.json');
    assert.ok(zcodePaths.includes('/home/me/.agents/mcp.json'));
    assert.ok(zcodePaths.includes('/work/project/.zcode/config.json'));
  } finally {
    await removeDir(dir);
  }
});

test('every client preset has a unique id and at least one config path', () => {
  const ids = CLIENT_PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const preset of CLIENT_PRESETS) {
    const paths = preset.paths({ cwd: '/work/project', home: '/home/me', appData: '/appdata' });
    assert.ok(paths.length > 0, preset.id);
    assert.ok(paths.every((p) => p.length > 0));
  }
  assert.equal(findPreset('nope'), undefined);
  assert.equal(findPreset('cursor')!.key, 'mcpServers');
  assert.equal(findPreset('vscode')!.key, 'servers');
});

test('use snippets point clients at the hub or wrap servers with the tap', () => {
  const entries = [
    { name: 'fs', definition: { type: 'stdio' as const, command: 'npx', args: ['-y', 'fs-server'], env: { ROOT: '/tmp' } } },
    { name: 'remote', definition: { type: 'http' as const, url: 'https://example.com/mcp' } },
  ];
  const cursor = findPreset('cursor')!;
  const httpSnippet = JSON.parse(buildUseSnippet(entries, cursor, { mode: 'http', port: 9223, bin: ['mcp-devtools'] }));
  assert.deepEqual(Object.keys(httpSnippet.mcpServers), ['fs', 'remote']);
  assert.equal(httpSnippet.mcpServers.fs.url, 'http://127.0.0.1:9223/fs/mcp');
  assert.equal(httpSnippet.mcpServers['remote'].url, 'http://127.0.0.1:9223/remote/mcp');

  const vscode = JSON.parse(buildUseSnippet(entries, findPreset('vscode')!, { mode: 'http', port: 9223, bin: ['mcp-devtools'] }));
  assert.equal(vscode.servers.fs.type, 'http');

  const claude = JSON.parse(buildUseSnippet(entries, findPreset('claude-desktop')!, { mode: 'stdio', port: 9223, bin: ['npx', '-y', 'mcp-devtools'] }));
  assert.deepEqual(claude.mcpServers.fs, {
    command: 'npx',
    args: ['-y', 'mcp-devtools', 'run', '--name', 'fs', '--', 'npx', '-y', 'fs-server'],
    env: { ROOT: '/tmp' },
  });
  assert.deepEqual(claude.mcpServers.remote, { url: 'https://example.com/mcp' }, 'remote servers keep their URL when wrapped');
});
