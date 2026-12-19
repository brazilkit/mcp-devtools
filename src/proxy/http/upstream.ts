import type { EventLevel } from '../../store/types.ts';
import { errorMessage, truncateText } from '../../util/json.ts';
import { classifyMessage, flattenMessages, isRecord, rpcKey } from '../../util/jsonrpc.ts';
import { USER_AGENT } from '../../util/version.ts';
import type { Endpoint, EndpointCloseInfo } from '../stdio.ts';
import { parseSseStream } from './sse.ts';

export class UpstreamError extends Error {
  readonly statusCode: number | null;

  constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.name = 'UpstreamError';
    this.statusCode = statusCode;
  }
}

export interface HttpEndpointOptions {
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
  /** Max wait for response headers on any request. */
  headersTimeoutMs?: number;
}

const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const LEGACY_SSE_READY_TIMEOUT_MS = 30_000;
const ACCEPT_BOTH = 'application/json, text/event-stream';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function expectedKeys(msg: unknown): Set<string> {
  const keys = new Set<string>();
  for (const m of flattenMessages(msg)) {
    const c = classifyMessage(m);
    if (c.kind === 'request') {
      keys.add(rpcKey(c.id));
    }
  }
  return keys;
}

function protocolVersionOf(msg: unknown): string | null {
  if (isRecord(msg) && isRecord(msg.result) && typeof msg.result.protocolVersion === 'string') {
    return msg.result.protocolVersion;
  }
  return null;
}

/** fetch, but failing when headers take longer than `timeoutMs` to arrive. */
async function fetchWithHeadersTimeout(
  fetchFn: typeof fetch,
  url: URL,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`no response within ${timeoutMs} ms`)), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function statusLine(res: Response): string {
  return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
}

/**
 * Server-facing end of a Streamable HTTP session. Each message is a POST;
 * answers arrive as JSON or as an SSE stream, and a standalone GET stream
 * carries server-initiated messages.
 */
export class StreamableHttpUpstream implements Endpoint {
  onmessage: ((msg: unknown) => void) | null = null;
  onclose: ((info: EndpointCloseInfo) => void) | null = null;
  onlog: ((level: EventLevel, text: string) => void) | null = null;

  private readonly url: URL;
  private readonly opts: HttpEndpointOptions;
  private readonly fetchFn: typeof fetch;
  private readonly controller = new AbortController();
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private initKey: string | null = null;
  private closed = false;
  private serverStream: Promise<void> | null = null;

  constructor(url: string, opts: HttpEndpointOptions = {}) {
    this.url = new URL(url);
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private baseHeaders(accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      accept,
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      ...this.opts.headers,
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    if (this.protocolVersion) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }
    return headers;
  }

  async send(msg: unknown): Promise<void> {
    if (this.closed) {
      throw new UpstreamError('the connection to the server is closed');
    }
    const c = classifyMessage(msg);
    if (c.kind === 'request' && c.method === 'initialize') {
      this.initKey = rpcKey(c.id);
    }
    const res = await this.request('POST', JSON.stringify(msg));
    if (this.closed) {
      return;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UpstreamError(`${statusLine(res)}${text ? ` — ${truncateText(text.replace(/\s+/g, ' '), 300)}` : ''}`, res.status);
    }
    if (res.status === 202 || res.status === 204 || !res.body) {
      return;
    }
    const expected = expectedKeys(msg);
    if (expected.size === 0) {
      // Nothing to wait for; don't hold the connection open.
      await res.body.cancel().catch(() => undefined);
      return;
    }
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      // Resolve once headers are in so the client is never blocked behind a slow call.
      void this.readSse(res, expected);
      return;
    }
    const text = await res.text();
    if (this.closed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new UpstreamError(`${statusLine(res)} — body is not JSON`);
    }
    this.deliver(parsed);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.controller.abort();
    if (this.sessionId) {
      // Tell the server the session is over; best effort.
      void this.fetchFn(this.url, {
        method: 'DELETE',
        headers: this.baseHeaders(ACCEPT_BOTH),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
    }
    this.onclose?.({ reason: 'closed by the proxy', code: null, signal: null });
  }

  private async request(method: string, body?: string): Promise<Response> {
    try {
      return await fetchWithHeadersTimeout(
        this.fetchFn,
        this.url,
        { method, headers: this.baseHeaders(ACCEPT_BOTH), body },
        this.controller.signal,
        this.opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
      );
    } catch (err) {
      throw new UpstreamError(`cannot reach ${this.url}: ${errorMessage(err)}`);
    }
  }

  private deliver(msg: unknown): void {
    const c = classifyMessage(msg);
    if (c.kind === 'response' && this.initKey === rpcKey(c.id)) {
      this.initKey = null;
      this.protocolVersion = protocolVersionOf(msg);
      void this.openServerStream();
    }
    this.onmessage?.(msg);
  }

  /** Read the SSE answer to a POST until every request in it has been answered. */
  private async readSse(res: Response, expected: Set<string>): Promise<void> {
    try {
      for await (const event of parseSseStream(res.body!, this.controller.signal)) {
        if (event.event && event.event !== 'message') {
          continue;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(event.data);
        } catch {
          this.onlog?.('warn', `non-JSON event on the response stream: ${truncateText(event.data, 200)}`);
          continue;
        }
        this.deliver(msg);
        const c = classifyMessage(msg);
        if (c.kind === 'response' && expected.delete(rpcKey(c.id)) && expected.size === 0) {
          return;
        }
      }
      if (!this.closed && expected.size > 0) {
        this.onlog?.('warn', 'the server closed the response stream before answering');
      }
    } catch (err) {
      if (!this.closed) {
        this.onlog?.('error', `response stream failed: ${errorMessage(err)}`);
      }
    }
  }

  private openServerStream(): Promise<void> {
    if (!this.serverStream) {
      this.serverStream = this.runServerStream();
    }
    return this.serverStream;
  }

  /** The standalone GET stream, reopened while the session lives. */
  private async runServerStream(): Promise<void> {
    let delay = 500;
    while (!this.closed) {
      let res: Response;
      try {
        res = await fetchWithHeadersTimeout(
          this.fetchFn,
          this.url,
          { method: 'GET', headers: this.baseHeaders('text/event-stream') },
          this.controller.signal,
          this.opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
        );
      } catch (err) {
        if (this.closed) {
          return;
        }
        this.onlog?.('warn', `cannot open the server message stream: ${errorMessage(err)}`);
        await sleep(delay);
        delay = Math.min(delay * 2, 10_000);
        continue;
      }
      if (res.status === 405 || res.status === 404) {
        this.onlog?.('info', 'server offers no GET event stream; its notifications arrive during requests only');
        return;
      }
      if (!res.ok || !res.body) {
        this.onlog?.('warn', `server message stream: ${statusLine(res)}`);
        await sleep(delay);
        delay = Math.min(delay * 2, 10_000);
        continue;
      }
      try {
        for await (const event of parseSseStream(res.body, this.controller.signal)) {
          if (event.event && event.event !== 'message') {
            continue;
          }
          try {
            this.deliver(JSON.parse(event.data));
          } catch {
            this.onlog?.('warn', `non-JSON event on the server stream: ${truncateText(event.data, 200)}`);
          }
        }
      } catch (err) {
        if (this.closed) {
          return;
        }
        this.onlog?.('warn', `server message stream failed: ${errorMessage(err)}`);
      }
      if (this.closed) {
        return;
      }
      // The server closed the stream (it may do so at any time): reconnect shortly.
      await sleep(1000);
    }
  }
}

/**
 * Server-facing end of the deprecated HTTP+SSE transport: one long GET stream
 * carries everything from the server; messages are POSTed to the endpoint it
 * announces.
 */
export class LegacySseUpstream implements Endpoint {
  onmessage: ((msg: unknown) => void) | null = null;
  onclose: ((info: EndpointCloseInfo) => void) | null = null;
  onlog: ((level: EventLevel, text: string) => void) | null = null;

  private readonly url: URL;
  private readonly opts: HttpEndpointOptions;
  private readonly fetchFn: typeof fetch;
  private readonly controller = new AbortController();
  private readonly ready: Promise<void>;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private endpointUrl: string | null = null;
  private protocolVersion: string | null = null;
  private initKey: string | null = null;
  private closed = false;

  constructor(url: string, opts: HttpEndpointOptions = {}) {
    this.url = new URL(url);
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
  }

  /** Resolves once the server announced its POST endpoint. */
  async start(): Promise<void> {
    void this.run();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.ready,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new UpstreamError(`${this.url} did not announce an SSE endpoint within ${LEGACY_SSE_READY_TIMEOUT_MS / 1000}s`)),
            LEGACY_SSE_READY_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async send(msg: unknown): Promise<void> {
    if (this.closed || !this.endpointUrl) {
      throw new UpstreamError('the connection to the server is closed');
    }
    const c = classifyMessage(msg);
    if (c.kind === 'request' && c.method === 'initialize') {
      this.initKey = rpcKey(c.id);
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      ...this.opts.headers,
    };
    if (this.protocolVersion) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }
    let res: Response;
    try {
      res = await fetchWithHeadersTimeout(
        this.fetchFn,
        new URL(this.endpointUrl, this.url),
        { method: 'POST', headers, body: JSON.stringify(msg) },
        this.controller.signal,
        this.opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
      );
    } catch (err) {
      throw new UpstreamError(`cannot reach the server: ${errorMessage(err)}`);
    }
    if (!res.ok) {
      throw new UpstreamError(statusLine(res), res.status);
    }
    await res.body?.cancel().catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.controller.abort();
    this.rejectReady?.(new UpstreamError('closed before the server announced an SSE endpoint'));
    this.rejectReady = null;
    this.onclose?.({ reason: 'closed by the proxy', code: null, signal: null });
  }

  private deliver(msg: unknown): void {
    const c = classifyMessage(msg);
    if (c.kind === 'response' && this.initKey === rpcKey(c.id)) {
      this.initKey = null;
      this.protocolVersion = protocolVersionOf(msg);
    }
    this.onmessage?.(msg);
  }

  private async run(): Promise<void> {
    try {
      const res = await fetchWithHeadersTimeout(
        this.fetchFn,
        this.url,
        {
          method: 'GET',
          headers: { accept: 'text/event-stream', 'user-agent': USER_AGENT, ...this.opts.headers },
        },
        this.controller.signal,
        this.opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
      );
      if (!res.ok || !res.body) {
        this.fail(new UpstreamError(statusLine(res), res.status));
        return;
      }
      for await (const event of parseSseStream(res.body, this.controller.signal)) {
        if (event.event === 'endpoint') {
          this.endpointUrl = new URL(event.data, this.url).toString();
          this.onlog?.('info', `legacy SSE endpoint: ${event.data}`);
          this.resolveReady?.();
          continue;
        }
        if (event.event && event.event !== 'message') {
          continue;
        }
        try {
          this.deliver(JSON.parse(event.data));
        } catch {
          this.onlog?.('warn', `non-JSON event on the SSE stream: ${truncateText(event.data, 200)}`);
        }
      }
    } catch (err) {
      if (!this.closed) {
        this.fail(new UpstreamError(`cannot reach ${this.url}: ${errorMessage(err)}`));
      }
      return;
    }
    if (this.closed || !this.endpointUrl) {
      return;
    }
    // A closed SSE stream is a dead session for this transport.
    this.closed = true;
    this.onclose?.({ reason: 'closed the SSE stream', code: null, signal: null });
  }

  private fail(err: Error): void {
    this.closed = true;
    this.rejectReady?.(err);
    this.rejectReady = null;
    this.onclose?.({ reason: err.message, code: null, signal: null });
  }
}
