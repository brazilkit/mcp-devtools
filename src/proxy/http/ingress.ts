import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EventLevel } from '../../store/types.ts';
import { classifyMessage, flattenMessages, rpcKey } from '../../util/jsonrpc.ts';
import type { Endpoint, EndpointCloseInfo } from '../stdio.ts';

const KEEP_ALIVE_MS = 15_000;

const SSE_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
} as const;

export function rpcError(code: number, message: string, id: string | number | null = null): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function sseFrame(msg: unknown): string {
  return `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
}

/** One open `text/event-stream` response. */
class SseWriter {
  protected readonly res: ServerResponse;
  protected ended = false;
  private readonly keepAlive: NodeJS.Timeout;

  constructor(res: ServerResponse) {
    this.res = res;
    res.writeHead(200, SSE_HEADERS);
    this.keepAlive = setInterval(() => {
      if (!this.ended) {
        this.res.write(': keep-alive\n\n');
      }
    }, KEEP_ALIVE_MS);
    this.keepAlive.unref();
  }

  write(msg: unknown): void {
    if (!this.ended) {
      this.res.write(sseFrame(msg));
    }
  }

  /** Same shape as a request's response stream, so either can carry server messages. */
  push(msg: unknown): void {
    this.write(msg);
  }

  get open(): boolean {
    return !this.ended && !this.res.writableEnded;
  }

  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    clearInterval(this.keepAlive);
    this.res.end();
  }
}

/** The response to a POST that carried requests. It closes once every request on it is answered. */
interface PostStream {
  readonly pending: Set<string>;
  /** SSE streams can carry server-initiated messages; a single JSON response cannot. */
  readonly carriesServerMessages: boolean;
  expect(key: string): void;
  answer(key: string, msg: unknown): void;
  push(msg: unknown): void;
  end(): void;
}

class SsePostStream extends SseWriter implements PostStream {
  readonly pending = new Set<string>();
  readonly carriesServerMessages = true;
  private readonly done: () => void;

  constructor(res: ServerResponse, done: () => void) {
    super(res);
    this.done = done;
    res.write(': open\n\n');
    res.on('close', () => this.finish());
  }

  expect(key: string): void {
    this.pending.add(key);
  }

  answer(key: string, msg: unknown): void {
    this.pending.delete(key);
    this.write(msg);
    if (this.pending.size === 0) {
      this.finish();
    }
  }

  override push(msg: unknown): void {
    this.write(msg);
  }

  override end(): void {
    this.finish();
  }

  private finish(): void {
    if (this.ended) {
      return;
    }
    super.end();
    this.done();
  }
}

class JsonPostStream implements PostStream {
  readonly pending = new Set<string>();
  readonly carriesServerMessages = false;
  private readonly res: ServerResponse;
  private readonly done: () => void;
  private readonly order: string[] = [];
  private readonly responses = new Map<string, unknown>();
  private ended = false;

  constructor(res: ServerResponse, done: () => void) {
    this.res = res;
    this.done = done;
    res.on('close', () => this.finish());
  }

  expect(key: string): void {
    this.pending.add(key);
    this.order.push(key);
  }

  answer(key: string, msg: unknown): void {
    this.responses.set(key, msg);
    this.pending.delete(key);
    if (this.pending.size === 0) {
      // Answer in request order, whatever order the server replied in.
      const ordered = this.order.flatMap((k) => {
        const m = this.responses.get(k);
        return m === undefined ? [] : [m];
      });
      this.ended = true;
      sendJson(this.res, 200, ordered.length === 1 ? ordered[0] : ordered);
      this.done();
    }
  }

  push(_msg: unknown): void {
    // A single JSON response cannot carry server-initiated messages.
  }

  end(): void {
    this.finish();
  }

  private finish(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (!this.res.writableEnded) {
      this.res.end();
    }
    this.done();
  }
}

/**
 * Client-facing end of a Streamable HTTP session (the 2025-03-26+ transport):
 * POST carries requests, answers come back as SSE (or JSON), and a standalone
 * GET stream carries server-initiated messages.
 */
export class StreamableHttpIngress implements Endpoint {
  readonly id: string;
  onmessage: ((msg: unknown) => void) | null = null;
  onclose: ((info: EndpointCloseInfo) => void) | null = null;
  onlog: ((level: EventLevel, text: string) => void) | null = null;

  private readonly postStreams = new Set<PostStream>();
  private readonly standalone = new Set<SseWriter>();
  private closed = false;

  constructor(id: string) {
    this.id = id;
  }

  /** True while the client has a GET event stream open. */
  get hasServerStream(): boolean {
    return this.standalone.size > 0;
  }

  /** `body` is the parsed JSON of a POST. */
  handle(req: IncomingMessage, res: ServerResponse, body?: unknown): void {
    res.setHeader('mcp-session-id', this.id);
    if (this.closed) {
      sendJson(res, 404, rpcError(-32001, 'Session not found'));
      return;
    }
    if (req.method === 'POST') {
      this.handlePost(req, res, body);
    } else if (req.method === 'GET') {
      this.handleGet(res);
    } else if (req.method === 'DELETE') {
      this.shutdown('client terminated the session');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
    } else {
      res.setHeader('allow', 'GET, POST, DELETE');
      sendJson(res, 405, rpcError(-32601, 'Method not allowed'));
    }
  }

  private handlePost(req: IncomingMessage, res: ServerResponse, body: unknown): void {
    const messages = Array.isArray(body) ? body : [body];
    if (messages.some((m) => typeof m !== 'object' || m === null || Array.isArray(m))) {
      sendJson(res, 400, rpcError(-32700, 'Parse error: invalid JSON-RPC message'));
      return;
    }
    const accept = String(req.headers['accept'] ?? '');
    const requests = messages.filter((m) => classifyMessage(m).kind === 'request');
    if (requests.length === 0) {
      // Notifications or responses only: nothing to answer.
      this.emitAll(messages);
      res.writeHead(202);
      res.end();
      return;
    }
    const sse = accept.includes('text/event-stream');
    if (!sse && !accept.includes('application/json')) {
      sendJson(res, 406, rpcError(-32000, 'Not Acceptable: client must accept application/json or text/event-stream'));
      return;
    }
    const remove = (): void => {
      this.postStreams.delete(stream);
    };
    const stream: PostStream = sse ? new SsePostStream(res, remove) : new JsonPostStream(res, remove);
    for (const r of requests) {
      stream.expect(rpcKey((r as { id: unknown }).id));
    }
    this.postStreams.add(stream);
    this.emitAll(messages);
  }

  private handleGet(res: ServerResponse): void {
    const writer = new SseWriter(res);
    res.write(': open\n\n');
    this.standalone.add(writer);
    res.on('close', () => {
      writer.end();
      this.standalone.delete(writer);
    });
  }

  private emitAll(messages: unknown[]): void {
    for (const m of messages) {
      this.onmessage?.(m);
    }
  }

  /**
   * Send a message to the client. Responses go to the request they answer;
   * server-initiated messages go to the GET stream when there is one, and
   * otherwise to every in-flight request stream.
   *
   * Returns false when a server-initiated request could not be delivered anywhere.
   */
  send(msg: unknown): Promise<void | boolean> {
    let delivered = true;
    for (const m of flattenMessages(msg)) {
      const c = classifyMessage(m);
      if (c.kind === 'response') {
        const key = rpcKey(c.id);
        for (const stream of this.postStreams) {
          if (stream.pending.has(key)) {
            stream.answer(key, m);
            break;
          }
        }
      } else {
        const targets: { push(m: unknown): void }[] =
          this.standalone.size > 0
            ? [...this.standalone]
            : [...this.postStreams].filter((s) => s.carriesServerMessages);
        if (targets.length === 0) {
          if (c.kind === 'request') {
            delivered = false;
          }
          continue;
        }
        for (const t of targets) {
          t.push(m);
        }
      }
    }
    return Promise.resolve(delivered);
  }

  close(): Promise<void> {
    this.shutdown('closed by the proxy');
    return Promise.resolve();
  }

  private shutdown(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const s of this.postStreams) {
      s.end();
    }
    this.postStreams.clear();
    for (const w of this.standalone) {
      w.end();
    }
    this.standalone.clear();
    this.onclose?.({ reason, code: null, signal: null });
  }
}
