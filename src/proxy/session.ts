import type { Store } from '../store/store.ts';
import type { SessionMode, UpstreamConfig } from '../store/types.ts';
import { startSession, wireDiagnostics, type RecorderOptions, type SessionRecorder } from '../record/recorder.ts';
import { errorMessage } from '../util/json.ts';
import { classifyMessage, flattenMessages } from '../util/jsonrpc.ts';
import type { Endpoint } from './stdio.ts';

export interface ProxiedSessionOptions {
  store: Store;
  name: string;
  mode: SessionMode;
  upstream: UpstreamConfig;
  pid?: number;
  parentId?: string | null;
}

const PROXY_ERROR_CODE = -32603;

/** A JSON-RPC error produced by the proxy itself, so failed requests never hang silently. */
function syntheticError(id: unknown, reason: string): unknown {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: PROXY_ERROR_CODE,
      message: `[mcp-devtools] ${reason}`,
      data: { source: 'mcp-devtools' },
    },
  };
}

function isRequest(m: unknown): m is { id: unknown } {
  return classifyMessage(m).kind === 'request' && typeof m === 'object' && m !== null;
}

/**
 * Wires one client-facing endpoint to one server endpoint and records
 * everything that flows between them. Messages are forwarded as-is; the only
 * messages the proxy ever invents are errors for requests the server can no
 * longer answer.
 */
export class ProxiedSession {
  readonly recorder: SessionRecorder;
  private readonly options: ProxiedSessionOptions;
  private downstream: Endpoint | null = null;
  private upstream: Endpoint | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | null = null;

  constructor(options: ProxiedSessionOptions, recorderOpts: RecorderOptions = {}) {
    this.options = options;
    this.recorder = startSession(
      options.store,
      {
        name: options.name,
        mode: options.mode,
        upstream: options.upstream,
        pid: options.pid,
        parentId: options.parentId ?? null,
      },
      recorderOpts,
    );
  }

  attach(downstream: Endpoint, upstream: Endpoint): void {
    this.downstream = downstream;
    this.upstream = upstream;
    downstream.onmessage = (msg) => {
      void this.onDownstream(msg);
    };
    downstream.onclose = (info) => {
      void this.close(info?.reason ?? 'client disconnected');
    };
    upstream.onmessage = (msg) => {
      this.recorder.record('s2c', msg);
      void this.deliver(msg);
    };
    upstream.onclose = (info) => {
      void this.close(`server ${info.reason}`);
    };
    wireDiagnostics(upstream, this.recorder);
  }

  close(reason: string): Promise<void> {
    if (!this.closing) {
      this.closing = this.shutdown(reason);
    }
    return this.closing;
  }

  /** Sends to the server are serialised so request order is preserved. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private onDownstream(msg: unknown): void {
    this.recorder.record('c2s', msg);
    void this.enqueue(async () => {
      if (this.closing || !this.upstream) {
        return;
      }
      try {
        await this.upstream.send(msg);
      } catch (err) {
        const reason = errorMessage(err);
        this.recorder.note('transport', `could not forward to the server: ${reason}`, {
          level: 'error',
          direction: 'c2s',
        });
        await this.answer(msg, `request could not reach the server (${reason})`, 's2c', (m) => this.downstream?.send(m));
      }
    });
  }

  private async deliver(msg: unknown): Promise<void> {
    const downstream = this.downstream;
    if (!downstream || this.closing) {
      return;
    }
    let undeliverable = false;
    try {
      undeliverable = (await downstream.send(msg)) === false;
    } catch (err) {
      this.recorder.note('transport', `could not deliver to the client: ${errorMessage(err)}`, {
        level: 'warn',
        direction: 's2c',
      });
      undeliverable = true;
    }
    if (undeliverable) {
      // The client has no stream for server-initiated requests (sampling,
      // elicitation…). Tell the server instead of letting it wait.
      await this.answer(
        msg,
        'the client has no open stream for server-initiated requests',
        'c2s',
        (m) => this.upstream?.send(m),
      );
    }
  }

  /** Replace every request in `msg` with a proxy error, record it, and send it back. */
  private async answer(msg: unknown, reason: string, direction: 'c2s' | 's2c', send: (m: unknown) => Promise<void | boolean> | undefined): Promise<void> {
    for (const m of flattenMessages(msg)) {
      if (!isRequest(m)) {
        continue;
      }
      const response = syntheticError(m.id, reason);
      this.recorder.record(direction, response);
      try {
        await send(response);
      } catch {
        // The far end is gone too; the record is what matters.
      }
    }
  }

  private async shutdown(reason: string): Promise<void> {
    const { downstream, upstream } = this;
    if (upstream) {
      upstream.onmessage = null;
      upstream.onclose = null;
    }
    if (downstream) {
      downstream.onmessage = null;
      downstream.onclose = null;
    }
    await this.chain.catch(() => undefined);
    if (downstream) {
      for (const pending of this.recorder.pendingRequests('c2s')) {
        const response = syntheticError(pending.id, `${reason} before it responded`);
        this.recorder.record('s2c', response);
        try {
          await downstream.send(response);
        } catch {
          // Already gone.
        }
      }
    }
    this.recorder.end(reason);
    await Promise.all([
      downstream?.close().catch(() => undefined),
      upstream?.close().catch(() => undefined),
    ]);
  }
}
