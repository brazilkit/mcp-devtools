import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI, removeDir, tempDir } from '../helpers.ts';

/** Run the CLI as a user would, with `home` standing in for the user's home directory. */
function cli(args: string[], cwd: string, home: string): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The onboarding path: read a client's config, write a hub config, print what the client should use instead. */
test('import then use moves a client onto the proxy without losing its settings', async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
  mkdirSync(project);

  // ZCode keeps its servers nested, next to settings that are not ours to touch.
  writeFileSync(
    join(home, '.zcode', 'cli', 'config.json'),
    JSON.stringify({
      plugins: { official: true },
      mcp: {
        servers: {
          remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret-token' } },
          slow: { type: 'stdio', command: 'tool', args: ['serve'], timeoutMs: 60000 },
        },
      },
    }),
  );

  // import: a server with secrets sends the file to the git-ignored local name.
  const imported = cli(['import', '--client', 'zcode'], project, home);
  assert.equal(imported.code, 0, imported.stderr);
  const hub = JSON.parse(readFileSync(join(project, 'mcp-devtools.config.local.json'), 'utf8'));
  assert.deepEqual(hub.servers, {
    remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret-token' } },
    slow: { type: 'stdio', command: 'tool', args: ['serve'], clientOptions: { timeoutMs: 60000 } },
  });
  assert.equal(readFileSync(join(home, '.zcode', 'cli', 'config.json'), 'utf8').includes('secret-token'), true, 'import only reads');

  // use: the client's own shape, pointing at the hub, keeping what the client had set for itself.
  const used = cli(['use', '--client', 'zcode'], project, home);
  assert.equal(used.code, 0, used.stderr);
  assert.deepEqual(JSON.parse(used.stdout), {
    mcp: {
      servers: {
        remote: { type: 'http', url: 'http://127.0.0.1:9223/remote/mcp' },
        slow: { type: 'http', url: 'http://127.0.0.1:9223/slow/mcp', timeoutMs: 60000 },
      },
    },
  });
  assert.ok(used.stderr.includes('~/.zcode/cli/config.json'), 'says where the snippet goes');

  // stdio mode wraps stdio servers in the tap and leaves remote ones as they are.
  const wrapped = cli(['use', '--client', 'zcode', '--mode', 'stdio', '--bin', 'node devtools.js'], project, home);
  assert.equal(wrapped.code, 0, wrapped.stderr);
  assert.deepEqual(JSON.parse(wrapped.stdout).mcp.servers, {
    remote: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret-token' } },
    slow: { type: 'stdio', command: 'node', args: ['devtools.js', 'run', '--name', 'slow', '--', 'tool', 'serve'], timeoutMs: 60000 },
  });

  // A client whose config is nowhere to be found is reported, not crashed.
  const missing = cli(['import', '--client', 'cursor'], project, home);
  assert.notEqual(missing.code, 0);
  assert.ok(missing.stderr.includes('could not find the Cursor config'));
});
