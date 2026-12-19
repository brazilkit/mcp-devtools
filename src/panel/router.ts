import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_EXPORT_MAX_BODY_BYTES, buildExport } from '../export/export.ts';
import { sendJson } from '../proxy/http/ingress.ts';
import { ReplayError, replayExchange } from '../replay/replay.ts';
import type { Store } from '../store/store.ts';
import type {
  ExchangeFilter,
  ExchangeRow,
  ExchangeStatus,
  LatencyStat,
  Origin,
  ServerStat,
  SessionListItem,
  SessionRow,
  StatusFilter,
} from '../store/types.ts';
import { errorMessage, isJsonContentType, readBody, safeJsonParse } from '../util/json.ts';
import { isRecord } from '../util/jsonrpc.ts';
import { error as logError } from '../util/log.ts';
import { version } from '../util/version.ts';
import type {
  ClearRequestBody,
  ExchangeDetailResponse,
  HealthResponse,
  OverviewResponse,
  ReplayRequestBody,
  ReplayResponse,
  ServerView,
  SessionView,
  UpdatesResponse,
} from './api-types.ts';
import { resolveWebDir, serveStatic } from './static.ts';

export interface PanelOptions {
  store: Store;
  mode: 'hub' | 'ui';
  port: number;
  dbPath: string;
  /** Servers configured in the running hub, by name. */
  hubServers?: Record<string, { type: string }>;
}

class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const MAX_API_BODY = 1024 * 1024;

function intParam(value: string | null): number | null {
  if (value === null || value === '') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Shared by the list endpoint and export, so an export matches what is on screen. */
export function parseExchangeFilter(params: URLSearchParams): ExchangeFilter {
  const filter: ExchangeFilter = { limit: Math.min(Math.max(intParam(params.get('limit')) ?? 100, 1), 500) };
  const session = params.get('session');
  if (session) {
    filter.sessionId = session;
  }
  const name = params.get('name');
  if (name) {
    filter.name = name;
  }
  const method = params.get('method');
  if (method) {
    filter.method = method;
  }
  const status = params.get('status');
  if (status === 'ok' || status === 'error' || status === 'pending' || status === 'all') {
    filter.status = status as StatusFilter;
  }
  const q = params.get('q')?.trim();
  if (q) {
    filter.q = q;
  }
  const origin = params.get('origin');
  if (origin === 'all' || origin === 'live' || origin === 'replay') {
    filter.origin = origin as Origin | 'all';
  }
  const before = params.get('before');
  if (before) {
    const sep = before.indexOf(':');
    const ts = Number(before.slice(0, sep));
    const id = before.slice(sep + 1);
    if (sep > 0 && Number.isFinite(ts) && id) {
      filter.before = { ts, id };
    }
  }
  const since = intParam(params.get('since'));
  if (since !== null && since > 0) {
    filter.since = since;
  }
  return filter;
}

function processAlive(pid: number | null): boolean {
  if (pid === null) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isLive(s: SessionListItem): boolean {
  return s.endedAt === null && processAlive(s.pid);
}

/** Sessions whose proxy process died without closing them are marked ended. */
function sweepStale(store: Store): void {
  for (const s of store.listSessions({ limit: 1000 })) {
    if (s.endedAt === null && !processAlive(s.pid)) {
      store.updateSession(s.id, {
        endedAt: s.lastTs ?? s.startedAt,
        endReason: 'proxy process exited without closing the session',
      });
    }
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!isJsonContentType(String(req.headers['content-type'] ?? ''))) {
    throw new ApiError('Content-Type must be application/json', 415);
  }
  let text: string;
  try {
    text = (await readBody(req, MAX_API_BODY)).toString('utf8');
  } catch {
    throw new ApiError('Could not read the request body');
  }
  const parsed = safeJsonParse(text);
  if (!parsed.ok || !isRecord(parsed.value)) {
    throw new ApiError('Request body must be a JSON object');
  }
  return parsed.value;
}

function findToolSchema(store: Store, sessionId: string, tool: string | null): Record<string, unknown> | null {
  if (!tool) {
    return null;
  }
  for (const list of store.recentRequests(sessionId, 'tools/list', 5)) {
    const parsed = safeJsonParse(list.response ?? '');
    if (!parsed.ok || !isRecord(parsed.value) || !isRecord(parsed.value.result) || !Array.isArray(parsed.value.result.tools)) {
      continue;
    }
    for (const t of parsed.value.result.tools) {
      if (isRecord(t) && t.name === tool && isRecord(t.inputSchema)) {
        return t.inputSchema;
      }
    }
  }
  return null;
}

/**
 * A session as the panel may see it. `upstream` says how the server was reached
 * (command, env, headers); it is kept for replay and never leaves the process.
 */
function publicSession<T extends SessionRow>(session: T): Omit<T, 'upstream'> {
  const { upstream: _upstream, ...rest } = session;
  return rest;
}

/** Serves the web UI and the JSON API the UI talks to. */
export function createPanelHandler(opts: PanelOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const webDir = resolveWebDir();
  const { store } = opts;

  const sessionView = (s: SessionListItem): SessionView => ({ ...publicSession(s), live: isLive(s) });

  async function overview(name: string | null): Promise<OverviewResponse> {
    sweepStale(store);
    const stats: ServerStat[] = store.serverStats();
    const liveByPid = new Map<string, number>();
    for (const s of store.listSessions({ limit: 1000 })) {
      if (isLive(s)) {
        liveByPid.set(s.name, (liveByPid.get(s.name) ?? 0) + 1);
      }
    }
    const views: ServerView[] = stats.map((s) => ({
      ...s,
      live: liveByPid.get(s.name) ?? 0,
      configured: Boolean(opts.hubServers && s.name in opts.hubServers),
      transport: opts.hubServers?.[s.name]?.type as ServerView['transport'],
    }));
    for (const [name, def] of Object.entries(opts.hubServers ?? {})) {
      if (!stats.some((s) => s.name === name)) {
        views.push({
          name,
          sessions: 0,
          liveSessions: 0,
          live: 0,
          calls: 0,
          errors: 0,
          lastTs: null,
          configured: true,
          transport: def.type as ServerView['transport'],
        });
      }
    }
    return {
      servers: views,
      // Servers are always listed in full; the stats follow the selected server.
      latency: store.latency({ name: name ?? undefined }),
      sessions: store
        .listSessions({ limit: 50, name: name ?? undefined })
        .map(sessionView),
      hub: { mode: opts.mode, port: opts.port, servers: Object.keys(opts.hubServers ?? {}) },
      dbPath: opts.dbPath,
      now: Date.now(),
    };
  }

  async function exchangeDetail(id: string): Promise<ExchangeDetailResponse> {
    const exchange = store.getExchange(id);
    if (!exchange) {
      throw new ApiError(`exchange ${id} not found`, 404);
    }
    const session = store.getSession(exchange.sessionId);
    if (!session) {
      throw new ApiError(`session ${exchange.sessionId} not found`, 404);
    }
    const end = exchange.ts + (exchange.durationMs ?? 0);
    const events = store.listEvents({
      sessionId: exchange.sessionId,
      limit: 100,
      minTs: exchange.ts - 5000,
      maxTs: end + 2000,
    }).items.reverse();
    return {
      exchange,
      session: publicSession(session),
      sessionMode: session.mode,
      events,
      toolSchema: exchange.method === 'tools/call' ? findToolSchema(store, exchange.sessionId, exchange.tool) : null,
    };
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const [resource, id] = url.pathname.slice('/api/'.length).split('/').filter(Boolean);
    const method = req.method;

    if (method === 'GET' && resource === 'health') {
      const body: HealthResponse = { ok: true, version: version(), mode: opts.mode, pid: process.pid, port: opts.port };
      sendJson(res, 200, body);
      return;
    }
    if (method === 'GET' && resource === 'overview') {
      sendJson(res, 200, await overview(url.searchParams.get('name')));
      return;
    }
    if (method === 'GET' && resource === 'sessions' && !id) {
      const name = url.searchParams.get('name') ?? undefined;
      sendJson(res, 200, store.listSessions({ name, limit: Math.min(intParam(url.searchParams.get('limit')) ?? 100, 500) }).map(sessionView));
      return;
    }
    if (method === 'GET' && resource === 'sessions' && id) {
      const all = store.listSessions({ limit: 1000 }).find((s) => s.id === id);
      if (!all) {
        throw new ApiError(`session ${id} not found`, 404);
      }
      const latency: LatencyStat = store.latency({ sessionId: id });
      sendJson(res, 200, { session: sessionView(all), latency });
      return;
    }
    if (method === 'GET' && resource === 'exchanges' && !id) {
      sendJson(res, 200, store.queryExchanges(parseExchangeFilter(url.searchParams)));
      return;
    }
    if (method === 'GET' && resource === 'exchanges' && id) {
      sendJson(res, 200, await exchangeDetail(id));
      return;
    }
    if (method === 'GET' && resource === 'events') {
      const sessionId = url.searchParams.get('session');
      if (!sessionId) {
        throw new ApiError('Missing "session" query parameter');
      }
      const before = parseExchangeFilter(url.searchParams).before;
      sendJson(res, 200, store.listEvents({ sessionId, limit: Math.min(intParam(url.searchParams.get('limit')) ?? 100, 500), before }));
      return;
    }
    if (method === 'GET' && resource === 'updates') {
      const since = intParam(url.searchParams.get('since')) ?? 0;
      const batch = store.changesSince(Number.isFinite(since) ? since : 0);
      const body: UpdatesResponse = { ...batch, now: Date.now() };
      sendJson(res, 200, body);
      return;
    }
    if (method === 'GET' && resource === 'export') {
      const options = {
        format: (url.searchParams.get('format') === 'markdown' ? 'markdown' : 'json') as 'json' | 'markdown',
        filter: parseExchangeFilter(url.searchParams),
        redact: url.searchParams.get('redact') !== '0',
        maxBodyBytes: intParam(url.searchParams.get('maxBody')) ?? DEFAULT_EXPORT_MAX_BODY_BYTES,
      };
      const only = url.searchParams.get('id');
      let result;
      if (only) {
        // "Export this call": a single exchange, whatever the filters say.
        const row = store.getExchange(only);
        if (!row) {
          throw new ApiError(`exchange ${only} not found`, 404);
        }
        result = buildExport(store, options, Date.now(), [row]);
      } else {
        result = buildExport(store, options, Date.now());
      }
      res.writeHead(200, {
        'content-type': result.contentType,
        'content-disposition': `attachment; filename="${result.filename}"`,
        'x-export-rows': String(result.rows),
        'x-export-truncated': String(result.truncated),
        'cache-control': 'no-store',
      });
      res.end(result.content);
      return;
    }
    if (method === 'POST' && resource === 'replay') {
      const body = (await readJsonBody(req)) as unknown as ReplayRequestBody;
      if (typeof body.exchangeId !== 'string') {
        throw new ApiError('"exchangeId" is required');
      }
      const result: ReplayResponse = await replayExchange(
        store,
        {
          exchangeId: body.exchangeId,
          params: body.params,
          hasParams: 'params' in body,
          timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
        },
        undefined,
      );
      sendJson(res, 200, result);
      return;
    }
    if ((method === 'POST' || method === 'DELETE') && (resource === 'clear' || resource === 'data')) {
      let body: ClearRequestBody = {};
      if (method === 'POST') {
        body = (await readJsonBody(req)) as unknown as ClearRequestBody;
      }
      if (body.all === true || (method === 'DELETE' && !body.sessionId && !body.name)) {
        store.clearAll();
        sendJson(res, 200, { ok: true, deleted: 'all' });
        return;
      }
      if (typeof body.sessionId !== 'string' && typeof body.name !== 'string') {
        throw new ApiError('Provide "all", "sessionId" or "name"');
      }
      const deleted = store.deleteSessions({
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
      });
      sendJson(res, 200, { ok: true, deleted });
      return;
    }
    throw new ApiError(`No such API route: ${method} ${url.pathname}`, 404);
  }

  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/')) {
      await serveStatic(webDir, url.pathname, res);
      return;
    }
    try {
      await handleApi(req, res, url);
    } catch (err) {
      if (err instanceof ApiError) {
        sendJson(res, err.status, { error: err.message });
      } else if (err instanceof ReplayError) {
        sendJson(res, err.statusCode, { error: err.message, replay: err.replay });
      } else {
        logError(`API error on ${req.method} ${url.pathname}: ${errorMessage(err)}`);
        if (!res.headersSent) {
          sendJson(res, 500, { error: errorMessage(err) });
        } else {
          res.end();
        }
      }
    }
  };
}
