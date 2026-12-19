import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const NOT_BUILT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>MCP DevTools</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1218;color:#d7dde8;font:15px/1.6 system-ui,sans-serif}
  main{max-width:34rem;padding:2rem}code{background:#1c222c;padding:.15em .4em;border-radius:4px}
  h1{font-size:1.3rem;margin:0 0 .5rem}
</style></head>
<body><main>
  <h1>The panel UI has not been built yet</h1>
  <p>The API is running. To get the interface, build the web assets from the repository root:</p>
  <p><code>npm install &amp;&amp; npm run build:ui</code></p>
  <p>Then reload this page.</p>
</main></body></html>`;

/** Where the built web assets live, or null if they have not been built. */
export function resolveWebDir(): string | null {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const candidates = [
    process.env['MCP_DEVTOOLS_WEB_DIR'],
    join(here, '..', 'web'),
    resolve(process.cwd(), 'dist', 'web'),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

export async function serveStatic(root: string | null, pathname: string, res: ServerResponse): Promise<void> {
  if (!root) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(NOT_BUILT);
    return;
  }
  let rel = '/index.html';
  try {
    rel = `/${decodeURIComponent(pathname)}`;
  } catch {
    // Malformed escapes fall through to the default page.
  }
  const base = resolve(root);
  let file = resolve(base, `.${rel}`);
  if (file !== base && !file.startsWith(base + sep)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('Forbidden');
    return;
  }
  try {
    if (!existsSync(file) || !statSync(file).isFile()) {
      // Single-page app: unknown paths get the shell.
      file = join(base, 'index.html');
    }
  } catch {
    file = join(base, 'index.html');
  }
  const immutable = rel.startsWith('/assets/');
  const headers = {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  try {
    const body = await readFile(file);
    res.writeHead(200, { ...headers, 'content-length': String(body.length) });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  }
}
