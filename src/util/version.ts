import { readFileSync } from 'node:fs';

let cached: string | undefined;

/** Version of this package, read from the nearest package.json. */
export function version(): string {
  if (cached !== undefined) {
    return cached;
  }
  try {
    // dist/util/version.js -> <pkg>/package.json; src/util/version.ts -> repo root.
    const url = new URL('../../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(url, 'utf8')) as { version?: string };
    cached = pkg.version ?? '0.0.0';
  } catch {
    cached = '0.0.0';
  }
  return cached;
}

export const USER_AGENT = `mcp-devtools/${version()}`;
