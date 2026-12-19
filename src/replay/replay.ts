import { startSession, wireDiagnostics, type SessionRecorder } from '../record/recorder.ts';
import type { Store } from '../store/store.ts';
import type { ExchangeRow, UpstreamConfig } from '../store/types.ts';
import { errorMessage, safeJsonParse } from '../util/json.ts';
import { isRecord, rpcKey } from '../util/jsonrpc.ts';
import type { HttpEndpointOptions } from '../proxy/http/upstream.ts';
import type { Endpoint } from '../proxy/stdio.ts';
import { connectUpstream } from '../proxy/upstream.ts';
import { version } from '../util/version.ts';

const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

export class ReplayError extends Error {
  readonly statusCode: number;
  /** The recorded replay row, when the replay itself was recorded before failing. */
  readonly replay: ExchangeRow | null;

  constructor(message: string, statusCode = 400, replay: ExchangeRow | null = null) {
    super(message);
    this.name = 'ReplayError';
    this.statusCode = statusCode;
    this.replay = replay;
  }
}

export interface ReplayInput {
  exchangeId: string;
  /** Replacement params for the request. */
  params?: unknown;
  /** Whether `params` was supplied (it may legitimately be null). */
  hasParams: boolean;
  timeoutMs?: number;
  http?: HttpEndpointOptions;
}

export interface ReplayResult {
  original: ExchangeRow;
  replay: ExchangeRow;
  sessionId: string;
}

interface Waiting {
  resolve: (msg: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Minimal request/response client over an Endpoint. Everything it sends and
 * receives is recorded into the replay session.
 */
class DirectClient {
  private readonly endpoint: Endpoint;
  private readonly recorder: SessionRecorder;
  private nextId = 1;
  private readonly waiting = new Map<string, Waiting>();

  constructor(endpoint: Endpoint, recorder: SessionRecorder) {
    this.endpoint = endpoint;
    this.recorder = recorder;
  }

  attach(): void {
    this.endpoint.onmessage = (msg) => {
      this.recorder.record('s2c', msg);
      if (isRecord(msg) && ('result' in msg || 'error' in msg)) {
        const waiter = this.waiting.get(rpcKey(msg.id));
        if (waiter) {
          clearTimeout(waiter.timer);
          this.waiting.delete(rpcKey(msg.id));
          waiter.resolve(msg);
        }
      }
    };
    this.endpoint.onclose = (info) => {
      this.failAll(new Error(`server ${info.reason}`));
    };
    wireDiagnostics(this.endpoint, this.recorder);
  }

  notify(method: string, params?: unknown): Promise<void> {
    const msg = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) };
    this.recorder.record('c2s', msg);
    return Promise.resolve(this.endpoint.send(msg)).then(() => undefined);
  }

  /** Returns the response along with the id of the exchange row recording it. */
  async request(
    method: string,
    params: unknown,
    timeoutMs: number,
    opts: { replayOf?: string | null } = {},
  ): Promise<{ response: unknown; exchangeId: string }> {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    const [exchangeId] = this.recorder.record('c2s', msg, opts);
    return new Promise((resolve, reject) => {
      const key = rpcKey(id);
      const timer = setTimeout(() => {
        this.waiting.delete(key);
        reject(new ReplayError(`the server did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`, 504));
      }, timeoutMs);
      this.waiting.set(key, {
        resolve: (response) => resolve({ response, exchangeId: exchangeId ?? '' }),
        reject,
        timer,
      });
      void Promise.resolve(this.endpoint.send(msg)).catch((err: unknown) => {
        clearTimeout(timer);
        this.waiting.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private failAll(err: Error): void {
    for (const waiter of this.waiting.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiting.clear();
  }
}

function recordedInitializeParams(store: Store, sessionId: string): unknown {
  const init = store.latestRequest(sessionId, 'initialize');
  if (!init) {
    return undefined;
  }
  const parsed = safeJsonParse(init.request);
  return parsed.ok && isRecord(parsed.value) ? parsed.value.params : undefined;
}

/**
 * Re-run a recorded request against the real server: start (or connect to) the
 * server, replay the original handshake, send the request — with edited params
 * if given — and record the whole thing as a new replay session.
 */
export async function replayExchange(store: Store, input: ReplayInput, maxBodyBytes?: number): Promise<ReplayResult> {
  const original = store.getExchange(input.exchangeId);
  if (!original) {
    throw new ReplayError(`exchange ${input.exchangeId} not found`, 404);
  }
  if (original.direction !== 'c2s') {
    throw new ReplayError('only client → server requests can be replayed');
  }
  const parsed = safeJsonParse(original.request);
  if (!parsed.ok || !isRecord(parsed.value) || typeof parsed.value.method !== 'string') {
    throw new ReplayError('the original request body was truncated or malformed, so it cannot be replayed');
  }
  const source = store.getSession(original.sessionId);
  const upstream = source ? store.getSessionUpstream(source.id) : null;
  if (!source || !upstream) {
    throw new ReplayError('this session has no server connection details, so it cannot be replayed');
  }
  const method = parsed.value.method;
  const params = input.hasParams ? input.params : parsed.value.params;

  const recorder = startSession(
    store,
    { name: source.name, mode: 'replay', upstream, parentId: source.id, pid: process.pid },
    { maxBodyBytes },
  );
  recorder.note('lifecycle', `replaying ${method}${original.tool ? ` ${original.tool}` : ''} from session ${source.id}`);

  let endpoint: Endpoint | null = null;
  let replayId: string | null = null;
  const replayRow = (): ExchangeRow | null => (replayId ? store.getExchange(replayId) : null);
  try {
    endpoint = await connectUpstream(upstream as UpstreamConfig, input.http);
    const client = new DirectClient(endpoint, recorder);
    client.attach();

    const initParams = recordedInitializeParams(store, source.id) ?? {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcp-devtools-replay', version: version() },
    };
    const init = await client.request('initialize', initParams, INITIALIZE_TIMEOUT_MS);
    if (isRecord(init.response) && 'error' in init.response) {
      throw new ReplayError(`the server refused to initialize: ${JSON.stringify(init.response.error)}`, 502);
    }
    await client.notify('notifications/initialized');

    const call = await client.request(method, params, input.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, {
      replayOf: original.id,
    });
    replayId = call.exchangeId;
  } catch (err) {
    recorder.end(`replay failed: ${errorMessage(err)}`);
    await endpoint?.close().catch(() => undefined);
    if (err instanceof ReplayError) {
      throw new ReplayError(err.message, err.statusCode, replayRow());
    }
    throw new ReplayError(errorMessage(err), 502, replayRow());
  }
  recorder.end('replay finished');
  await endpoint?.close().catch(() => undefined);
  const replay = replayRow();
  if (!replay) {
    throw new ReplayError('the replay was not recorded', 500);
  }
  return { original, replay, sessionId: recorder.session.id };
}
