import type { IncomingMessage } from 'node:http';

export { formatBytes, formatClock, formatDuration, singleLine, truncateText } from './format.ts';

export interface SerializedBody {
  text: string;
  bytes: number;
  truncated: boolean;
}

/**
 * JSON-encode a payload for storage, cutting it at `maxBytes` if it is larger.
 * The original size is always reported so the UI can say "12.3 KB (truncated)".
 */
export function serializeBody(value: unknown, maxBytes: number): SerializedBody {
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch {
    text = String(value);
  }
  const bytes = Buffer.byteLength(text);
  if (bytes <= maxBytes) {
    return { text, bytes, truncated: false };
  }
  let cut = text.slice(0, maxBytes);
  // Don't leave a dangling high surrogate at the cut point.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return {
    text: `${cut}\n…[truncated by mcp-devtools: showing ${maxBytes} of ${bytes} bytes]`,
    bytes,
    truncated: true,
  };
}

export function safeJsonParse(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Try to parse a value for display; returns null when the stored text was truncated. */
export function parseStored(text: string | null): { json: unknown; raw: string } | null {
  if (text === null) {
    return null;
  }
  const parsed = safeJsonParse(text);
  return { json: parsed.ok ? parsed.value : null, raw: text };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/** True for `application/json` and `…+json`, ignoring parameters. */
export function isJsonContentType(value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }
  const type = value.split(';')[0]!.trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

/** Read a request body as text, rejecting payloads above `limit` bytes. */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLargeError(limit));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export class BodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Request body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
    this.limit = limit;
  }
}
