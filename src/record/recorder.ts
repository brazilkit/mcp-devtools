import type {
  Direction,
  EventKind,
  EventLevel,
  EventRow,
  ExchangeRow,
  ExchangeStatus,
  Origin,
  SessionMode,
  SessionRow,
  UpstreamConfig,
} from '../store/types.ts';
import { safeJsonParse, serializeBody } from '../util/json.ts';
import { classifyMessage, flattenMessages, isRecord, opposite, rpcKey, targetOf } from '../util/jsonrpc.ts';
import { ulid } from '../util/ids.ts';
import { errorSummary, statusOf, summarizeParams, summarizeResult } from './summarize.ts';

/** Per-message storage cap. 1 MiB keeps typical screenshots (base64 PNG) whole. */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface RecorderSink {
  createSession(row: SessionRow): void;
  upsertExchange(row: ExchangeRow): void;
  insertEvent(row: EventRow): void;
  updateSession(id: string, patch: Partial<SessionRow>): void;
}

export interface RecorderOptions {
  maxBodyBytes?: number;
  now?: () => number;
}

export interface SessionInput {
  id?: string;
  name: string;
  mode: SessionMode;
  upstream?: UpstreamConfig | null;
  pid?: number | null;
  parentId?: string | null;
  startedAt?: number;
}

export interface PendingRequest {
  id: string | number;
  method: string;
  rpcId: string | null;
}

interface Pending {
  row: ExchangeRow;
  id: string | number;
  method: string;
}

/**
 * Record an endpoint's diagnostics (stderr, stray stdout, transport notices)
 * into a session. Shared by the proxy and the replay client.
 */
export function wireDiagnostics(endpoint: {
  onlog: ((level: EventLevel, text: string) => void) | null;
  onstderr?: ((level: EventLevel, line: string) => void) | null;
  onraw?: ((text: string) => void) | null;
}, recorder: SessionRecorder): void {
  endpoint.onlog = (level, text) => recorder.note('transport', text, { level });
  if ('onstderr' in endpoint) {
    endpoint.onstderr = (level, line) => recorder.note('stderr', line, { level, direction: 's2c' });
    endpoint.onraw = (text) => recorder.note('raw', text, { level: 'error', direction: 's2c' });
  }
}

/** Create the session row, persist it, and return its recorder. */
export function startSession(sink: RecorderSink, input: SessionInput, opts: RecorderOptions = {}): SessionRecorder {
  const now = opts.now ?? Date.now;
  const startedAt = input.startedAt ?? now();
  const session: SessionRow = {
    id: input.id ?? ulid(startedAt),
    name: input.name,
    mode: input.mode,
    client: null,
    server: null,
    protocolVersion: null,
    upstream: input.upstream ? JSON.stringify(input.upstream) : null,
    startedAt,
    endedAt: null,
    endReason: null,
    pid: input.pid ?? null,
    parentId: input.parentId ?? null,
  };
  sink.createSession(session);
  return new SessionRecorder(sink, session, opts);
}

/**
 * Observes the JSON-RPC traffic of one client↔server session: pairs requests
 * with responses, and writes exchanges and events to a sink. It never alters
 * messages — the proxy is responsible for forwarding them untouched.
 */
export class SessionRecorder {
  readonly session: SessionRow;
  private readonly sink: RecorderSink;
  private readonly pending = new Map<string, Pending>();
  private readonly maxBodyBytes: number;
  private readonly now: () => number;
  private readonly origin: Origin;
  private seq = 0;
  private ended = false;

  constructor(
    sink: RecorderSink,
    session: SessionRow,
    opts: RecorderOptions = {},
  ) {
    this.sink = sink;
    this.session = session;
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.now = opts.now ?? Date.now;
    this.origin = session.mode === 'replay' ? 'replay' : 'live';
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Record a message (or batch) that was observed flowing in `direction`.
   * Returns the ids of the exchange rows opened for any requests it contained.
   */
  record(direction: Direction, msg: unknown, opts: { replayOf?: string | null } = {}): string[] {
    const ts = this.now();
    // stdio taps hand over raw lines; anything that is not JSON is kept as a raw event.
    let payload: unknown = msg;
    if (typeof msg === 'string') {
      const parsed = safeJsonParse(msg);
      payload = parsed.ok ? parsed.value : msg;
    }
    const opened: string[] = [];
    for (const m of flattenMessages(payload)) {
      this.recordOne(direction, m, ts, opts, opened);
    }
    return opened;
  }

  /** Append a non-exchange event: stderr output, transport notices, raw lines… */
  note(kind: EventKind, data: unknown, extra: { direction?: Direction; method?: string | null; level?: EventLevel } = {}): void {
    const ts = this.now();
    const text = typeof data === 'string' ? data : serializeBody(data, this.maxBodyBytes).text;
    this.sink.insertEvent({
      id: ulid(ts),
      sessionId: this.session.id,
      sessionName: this.session.name,
      seq: ++this.seq,
      ts,
      kind,
      direction: extra.direction ?? null,
      method: extra.method ?? null,
      level: extra.level ?? null,
      data: text,
    });
  }

  /** Requests that have been sent but not answered yet. */
  pendingRequests(direction: Direction): PendingRequest[] {
    const out: PendingRequest[] = [];
    for (const p of this.pending.values()) {
      if (p.row.direction === direction) {
        out.push({ id: p.id, method: p.method, rpcId: p.row.rpcId });
      }
    }
    return out;
  }

  /** End the session: unanswered requests become `aborted`. */
  end(reason: string): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    const ts = this.now();
    for (const p of this.pending.values()) {
      this.finish(p, 'aborted', null, reason, ts);
    }
    this.pending.clear();
    this.session.endedAt = ts;
    this.session.endReason = reason;
    this.sink.updateSession(this.session.id, { endedAt: ts, endReason: reason });
  }

  private recordOne(direction: Direction, m: unknown, ts: number, opts: { replayOf?: string | null }, opened: string[]): void {
    const c = classifyMessage(m);
    switch (c.kind) {
      case 'request': {
        const key = `${direction}|${rpcKey(c.id)}`;
        const prev = this.pending.get(key);
        if (prev) {
          this.finish(prev, 'error', null, 'Request id reused before the previous response arrived', ts);
          this.pending.delete(key);
        }
        const body = serializeBody(m, this.maxBodyBytes);
        const params = isRecord(m) ? m.params : undefined;
        const row: ExchangeRow = {
          id: ulid(ts),
          sessionId: this.session.id,
          sessionName: this.session.name,
          seq: ++this.seq,
          ts,
          direction,
          method: c.method,
          rpcId: String(c.id),
          tool: targetOf(c.method, params),
          status: 'pending',
          durationMs: null,
          request: body.text,
          response: null,
          preview: summarizeParams(params),
          resultPreview: null,
          error: null,
          truncated: body.truncated ? 1 : 0,
          requestBytes: body.bytes,
          responseBytes: null,
          origin: this.origin,
          replayOf: opts.replayOf ?? null,
          updatedAt: ts,
        };
        this.pending.set(key, { row, id: c.id, method: c.method });
        this.sink.upsertExchange(row);
        opened.push(row.id);
        if (direction === 'c2s' && c.method === 'initialize') {
          this.captureClient(params);
        }
        break;
      }
      case 'notification': {
        this.sink.insertEvent({
          id: ulid(ts),
          sessionId: this.session.id,
          sessionName: this.session.name,
          seq: ++this.seq,
          ts,
          kind: 'notification',
          direction,
          method: c.method,
          level: null,
          data: serializeBody(m, this.maxBodyBytes).text,
        });
        break;
      }
      case 'response': {
        const key = `${opposite(direction)}|${rpcKey(c.id)}`;
        const p = this.pending.get(key);
        if (!p) {
          this.note('orphan', `Response for unknown request id ${String(c.id)}`, { direction });
          return;
        }
        this.pending.delete(key);
        const status: ExchangeStatus = statusOf(m, p.method);
        this.finish(p, status, m, errorSummary(m, p.method), ts);
        if (p.method === 'initialize' && direction === 's2c' && isRecord(m)) {
          this.captureServer(m.result);
        }
        break;
      }
      default: {
        const isRawString = typeof m === 'string';
        this.note(
          'raw',
          isRawString ? m : `Non-JSON-RPC message on ${direction === 'c2s' ? 'client→server' : 'server→client'} channel: ${JSON.stringify(m)}`,
          { direction, level: 'error' },
        );
      }
    }
  }

  private finish(p: Pending, status: ExchangeStatus, response: unknown, error: string | null, ts: number): void {
    const row = p.row;
    row.status = status;
    row.updatedAt = ts;
    row.durationMs = ts - row.ts;
    if (response !== null) {
      const body = serializeBody(response, this.maxBodyBytes);
      row.response = body.text;
      row.responseBytes = body.bytes;
      row.truncated = (row.truncated & 1) | (body.truncated ? 2 : 0);
      row.resultPreview = summarizeResult(response);
    }
    row.error = error;
    this.sink.upsertExchange(row);
  }

  private label(info: unknown): string | null {
    if (!isRecord(info) || typeof info.name !== 'string') {
      return null;
    }
    return typeof info.version === 'string' ? `${info.name} ${info.version}` : info.name;
  }

  private captureClient(params: unknown): void {
    if (!isRecord(params)) {
      return;
    }
    const client = this.label(params.clientInfo);
    if (client) {
      this.session.client = client;
      this.sink.updateSession(this.session.id, { client });
    }
  }

  private captureServer(result: unknown): void {
    if (!isRecord(result)) {
      return;
    }
    const server = this.label(result.serverInfo);
    const protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : null;
    if (server || protocolVersion) {
      this.session.server = server ?? this.session.server;
      this.session.protocolVersion = protocolVersion ?? this.session.protocolVersion;
      this.sink.updateSession(this.session.id, { server: this.session.server, protocolVersion: this.session.protocolVersion });
    }
  }
}
