import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { parseSseStream } from '../src/proxy/http/sse.ts';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const CLI = join(ROOT, 'src', 'cli', 'bin.ts');

export function fixture(name: string): string {
  return join(ROOT, 'test', 'fixtures', name);
}

export function tempDir(prefix = 'mcp-devtools-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Windows can refuse to delete files that were just closed; retry briefly. */
export async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 50) {
        throw err;
      }
      await sleep(100);
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      const detail = lastError instanceof Error ? ` Last error: ${lastError.message}` : '';
      throw new Error(`timed out waiting for ${opts.what ?? 'condition'} after ${timeoutMs} ms.${detail}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * A hand-rolled JSON-RPC stdio client. It skips lines that are not JSON, so it
 * can also talk to misbehaving servers and act as a transparency oracle.
 */
export class RawStdioClient {
  readonly child: ChildProcess;
  stderr = '';
  private readonly queue: unknown[] = [];
  private readonly waiters: Array<(msg: unknown) => void> = [];
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(command: string, args: string[], env: Record<string, string> = {}) {
    this.child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = this.child.stdout!;
    const stdin = this.child.stdin!;
    const stderr = this.child.stderr!;
    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) {
        return;
      }
      try {
        const msg: unknown = JSON.parse(line);
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter(msg);
        } else {
          this.queue.push(msg);
        }
      } catch {
        // Not JSON: deliberately ignored.
      }
    });
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        const result = { code, signal };
        for (const waiter of this.waiters.splice(0)) {
          waiter({ __exited: result });
        }
        resolve(result);
      });
    });
  }

  send(msg: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  /** Next JSON message; resolves with `{ __exited }` if the process exits first. */
  next(timeoutMs = 10_000): Promise<unknown> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a stdio message')), timeoutMs);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  /** Close stdin and let the server exit on its own. */
  endInput(): void {
    this.child.stdin!.end();
  }

  exit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  kill(): void {
    this.child.kill();
  }
}

export interface RawPostResult {
  status: number;
  headers: Headers;
  contentType: string;
  messages: unknown[];
}

/** A hand-rolled Streamable HTTP client for protocol-level assertions. */
export class RawHttpClient {
  sessionId: string | null = null;
  private readonly url: string;
  private readonly headers: Record<string, string>;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.url = url;
    this.headers = headers;
  }

  async post(body: unknown, accept = 'application/json, text/event-stream'): Promise<RawPostResult> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept,
        ...this.headers,
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
    return this.collect(res);
  }

  async postText(body: string, headers: Record<string, string> = {}): Promise<RawPostResult> {
    const res = await fetch(this.url, { method: 'POST', headers, body });
    return this.collect(res);
  }

  private async collect(res: Response): Promise<RawPostResult> {
    const sid = res.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }
    const contentType = res.headers.get('content-type') ?? '';
    const messages: unknown[] = [];
    if (res.body && contentType.includes('text/event-stream')) {
      for await (const event of parseSseStream(res.body)) {
        messages.push(JSON.parse(event.data));
      }
    } else if (res.body && contentType.includes('application/json')) {
      const json: unknown = await res.json();
      if (Array.isArray(json)) {
        messages.push(...json);
      } else {
        messages.push(json);
      }
    } else {
      await res.text();
    }
    return { status: res.status, headers: res.headers, contentType, messages };
  }

  /**
   * Open the standalone GET event stream. Resolves once the server accepted it,
   * so anything the server pushes afterwards is guaranteed to be seen.
   */
  async openServerStream(): Promise<AsyncGenerator<unknown, void, void>> {
    const res = await fetch(this.url, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        ...this.headers,
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
    });
    if (!res.ok || !res.body) {
      throw new Error(`GET stream: HTTP ${res.status}`);
    }
    // Pull the first chunk so the response headers (and the ": open" line) are flushed.
    const reader = res.body.getReader();
    const first = await reader.read();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (first.value) {
          controller.enqueue(first.value);
        }
        if (first.done) {
          controller.close();
        }
      },
      async pull(controller) {
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return (async function* (): AsyncGenerator<unknown, void, void> {
      for await (const event of parseSseStream(stream)) {
        yield JSON.parse(event.data);
      }
    })();
  }

  delete(): Promise<Response> {
    return fetch(this.url, {
      method: 'DELETE',
      headers: this.sessionId ? { 'mcp-session-id': this.sessionId, ...this.headers } : this.headers,
    });
  }
}

export const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw-client', version: '0.0.1' } },
};
