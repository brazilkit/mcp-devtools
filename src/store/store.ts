import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openDatabase } from './db.ts';
import type {
  ChangeBatch,
  Cursor,
  EventKind,
  EventRow,
  ExchangeFilter,
  ExchangeRow,
  ExchangeStatus,
  ExchangeSummary,
  LatencyStat,
  Page,
  SessionListItem,
  SessionRow,
  ServerStat,
  UpstreamConfig,
} from './types.ts';

type Row = Record<string, unknown>;

const ERROR_STATUSES: ExchangeStatus[] = ['error', 'isError', 'aborted'];

function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function num(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function toSession(r: Row): SessionRow {
  return {
    id: String(r['id']),
    name: String(r['name']),
    mode: String(r['mode']) as SessionRow['mode'],
    client: str(r['client']),
    server: str(r['server']),
    protocolVersion: str(r['protocol_version']),
    upstream: str(r['upstream']),
    startedAt: Number(r['started_at']),
    endedAt: num(r['ended_at']),
    endReason: str(r['end_reason']),
    pid: num(r['pid']),
    parentId: str(r['parent_id']),
  };
}

function toExchange(r: Row): ExchangeRow {
  return {
    id: String(r['id']),
    sessionId: String(r['session_id']),
    sessionName: String(r['session_name']),
    seq: Number(r['seq']),
    ts: Number(r['ts']),
    direction: String(r['direction']) as ExchangeRow['direction'],
    method: String(r['method']),
    rpcId: str(r['rpc_id']),
    tool: str(r['tool']),
    status: String(r['status']) as ExchangeStatus,
    durationMs: num(r['duration_ms']),
    request: String(r['request']),
    response: str(r['response']),
    preview: str(r['preview']),
    resultPreview: str(r['result_preview']),
    error: str(r['error']),
    truncated: Number(r['truncated']),
    requestBytes: Number(r['request_bytes']),
    responseBytes: num(r['response_bytes']),
    origin: String(r['origin']) as ExchangeRow['origin'],
    replayOf: str(r['replay_of']),
    updatedAt: Number(r['updated_at']),
  };
}

function toSummary(r: Row): ExchangeSummary {
  return {
    id: String(r['id']),
    sessionId: String(r['session_id']),
    sessionName: String(r['session_name']),
    seq: Number(r['seq']),
    ts: Number(r['ts']),
    direction: String(r['direction']) as ExchangeSummary['direction'],
    method: String(r['method']),
    rpcId: str(r['rpc_id']),
    tool: str(r['tool']),
    status: String(r['status']) as ExchangeStatus,
    durationMs: num(r['duration_ms']),
    preview: str(r['preview']),
    resultPreview: str(r['result_preview']),
    error: str(r['error']),
    truncated: Number(r['truncated']),
    requestBytes: Number(r['request_bytes']),
    responseBytes: num(r['response_bytes']),
    origin: String(r['origin']) as ExchangeSummary['origin'],
    replayOf: str(r['replay_of']),
    updatedAt: Number(r['updated_at']),
    sessionMode: String(r['session_mode']) as ExchangeSummary['sessionMode'],
    sessionEndedAt: num(r['session_ended_at']),
  };
}

function toEvent(r: Row): EventRow {
  return {
    id: String(r['id']),
    sessionId: String(r['session_id']),
    sessionName: String(r['session_name']),
    seq: Number(r['seq']),
    ts: Number(r['ts']),
    kind: String(r['kind']) as EventKind,
    direction: str(r['direction']) as EventRow['direction'],
    method: str(r['method']),
    level: str(r['level']) as EventRow['level'],
    data: String(r['data']),
  };
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Compare stored JSON params with a candidate without key-order sensitivity. */
function sameParams(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ListEventsFilter {
  sessionId: string;
  limit: number;
  before?: Cursor;
  minTs?: number;
  maxTs?: number;
  kinds?: EventKind[];
}

export class Store {
  readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  static open(path: string): Store {
    return new Store(openDatabase(path));
  }

  static memory(): Store {
    return Store.open(':memory:');
  }

  close(): void {
    this.db.close();
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  /** Multi-statement write. IMMEDIATE takes the write lock up front so concurrent writers queue on busy_timeout. */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private change(now: number, sessionId: string, exchangeId: string | null, kind: 'exchange' | 'event' | 'session'): void {
    this.stmt('INSERT INTO changes (ts, session_id, exchange_id, kind) VALUES (?, ?, ?, ?)').run(
      now,
      sessionId,
      exchangeId,
      kind,
    );
  }

  // ---- sessions ---------------------------------------------------------------------------

  createSession(row: SessionRow): void {
    const now = Date.now();
    this.tx(() => {
      this.stmt(
        `INSERT INTO sessions (id, name, mode, client, server, protocol_version, upstream, started_at, ended_at, end_reason, pid, parent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.name,
        row.mode,
        row.client,
        row.server,
        row.protocolVersion,
        row.upstream,
        row.startedAt,
        row.endedAt,
        row.endReason,
        row.pid,
        row.parentId,
      );
      this.change(now, row.id, null, 'session');
    });
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    const columns: string[] = [];
    const values: (string | number | null)[] = [];
    const map: Record<string, string> = {
      name: 'name',
      mode: 'mode',
      client: 'client',
      server: 'server',
      protocolVersion: 'protocol_version',
      upstream: 'upstream',
      endedAt: 'ended_at',
      endReason: 'end_reason',
      pid: 'pid',
      parentId: 'parent_id',
    };
    for (const [key, column] of Object.entries(map)) {
      if (key in patch) {
        columns.push(`${column} = ?`);
        values.push((patch as Record<string, unknown>)[key] as string | number | null);
      }
    }
    if (columns.length === 0) {
      return;
    }
    values.push(id);
    this.tx(() => {
      this.stmt(`UPDATE sessions SET ${columns.join(', ')} WHERE id = ?`).run(...values);
      this.change(Date.now(), id, null, 'session');
    });
  }

  getSession(id: string): SessionRow | null {
    const row = this.stmt('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return row ? toSession(row) : null;
  }

  getSessionUpstream(id: string): UpstreamConfig | null {
    const row = this.stmt('SELECT upstream FROM sessions WHERE id = ?').get(id) as Row | undefined;
    if (!row || typeof row['upstream'] !== 'string') {
      return null;
    }
    try {
      return JSON.parse(row['upstream']) as UpstreamConfig;
    } catch {
      return null;
    }
  }

  listSessions(opts: { name?: string; limit?: number } = {}): SessionListItem[] {
    const limit = opts.limit ?? 100;
    const rows = opts.name
      ? (this.stmt(
          `SELECT s.*, COUNT(e.id) AS calls,
                  SUM(CASE WHEN e.status IN ('error','isError','aborted') THEN 1 ELSE 0 END) AS errors,
                  MAX(e.ts) AS last_ts
           FROM sessions s
           LEFT JOIN exchanges e ON e.session_id = s.id AND e.method = 'tools/call' AND e.origin = 'live'
           WHERE s.name = ?
           GROUP BY s.id ORDER BY s.started_at DESC LIMIT ?`,
        ).all(opts.name, limit) as Row[])
      : (this.stmt(
          `SELECT s.*, COUNT(e.id) AS calls,
                  SUM(CASE WHEN e.status IN ('error','isError','aborted') THEN 1 ELSE 0 END) AS errors,
                  MAX(e.ts) AS last_ts
           FROM sessions s
           LEFT JOIN exchanges e ON e.session_id = s.id AND e.method = 'tools/call' AND e.origin = 'live'
           GROUP BY s.id ORDER BY s.started_at DESC LIMIT ?`,
        ).all(limit) as Row[]);
    return rows.map((r) => ({
      ...toSession(r),
      calls: Number(r['calls'] ?? 0),
      errors: Number(r['errors'] ?? 0),
      lastTs: num(r['last_ts']),
    }));
  }

  /** Per-server aggregates for the sidebar. */
  serverStats(): ServerStat[] {
    const byName = new Map<string, ServerStat>();
    for (const r of this.stmt(
      `SELECT session_name AS name, COUNT(*) AS calls,
              SUM(CASE WHEN status IN ('error','isError','aborted') THEN 1 ELSE 0 END) AS errors,
              MAX(ts) AS last_ts
       FROM exchanges WHERE method = 'tools/call' AND origin = 'live'
       GROUP BY session_name`,
    ).all() as Row[]) {
      byName.set(String(r['name']), {
        name: String(r['name']),
        sessions: 0,
        liveSessions: 0,
        calls: Number(r['calls']),
        errors: Number(r['errors'] ?? 0),
        lastTs: num(r['last_ts']),
      });
    }
    for (const r of this.stmt(
      `SELECT name, COUNT(*) AS sessions, SUM(CASE WHEN ended_at IS NULL THEN 1 ELSE 0 END) AS live
       FROM sessions GROUP BY name`,
    ).all() as Row[]) {
      const name = String(r['name']);
      const stat = byName.get(name) ?? { name, sessions: 0, liveSessions: 0, calls: 0, errors: 0, lastTs: null };
      stat.sessions = Number(r['sessions']);
      stat.liveSessions = Number(r['live'] ?? 0);
      byName.set(name, stat);
    }
    return [...byName.values()].sort(
      (a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.name.localeCompare(b.name),
    );
  }

  // ---- exchanges --------------------------------------------------------------------------

  upsertExchange(row: ExchangeRow): void {
    this.tx(() => {
      this.stmt(
        `INSERT INTO exchanges (id, session_id, session_name, seq, ts, direction, method, rpc_id, tool, status, duration_ms,
                                request, response, preview, result_preview, error, truncated, request_bytes, response_bytes,
                                origin, replay_of, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status, duration_ms = excluded.duration_ms, response = excluded.response,
           result_preview = excluded.result_preview, error = excluded.error, truncated = excluded.truncated,
           response_bytes = excluded.response_bytes, updated_at = excluded.updated_at`,
      ).run(
        row.id,
        row.sessionId,
        row.sessionName,
        row.seq,
        row.ts,
        row.direction,
        row.method,
        row.rpcId,
        row.tool,
        row.status,
        row.durationMs,
        row.request,
        row.response,
        row.preview,
        row.resultPreview,
        row.error,
        row.truncated,
        row.requestBytes,
        row.responseBytes,
        row.origin,
        row.replayOf,
        row.updatedAt,
      );
      this.change(row.updatedAt, row.sessionId, row.id, 'exchange');
    });
  }

  getExchange(id: string): ExchangeRow | null {
    const row = this.stmt('SELECT * FROM exchanges WHERE id = ?').get(id) as Row | undefined;
    return row ? toExchange(row) : null;
  }

  /** The most recent client→server request of a method, e.g. the recorded `initialize`. */
  latestRequest(sessionId: string, method: string, tool?: string): ExchangeRow | null {
    const row = tool
      ? (this.stmt(
          `SELECT * FROM exchanges WHERE session_id = ? AND method = ? AND direction = 'c2s' AND tool = ?
           ORDER BY ts DESC LIMIT 1`,
        ).get(sessionId, method, tool) as Row | undefined)
      : (this.stmt(
          `SELECT * FROM exchanges WHERE session_id = ? AND method = ? AND direction = 'c2s'
           ORDER BY ts DESC LIMIT 1`,
        ).get(sessionId, method) as Row | undefined);
    return row ? toExchange(row) : null;
  }

  /** Recent requests of a method in a session, newest first. */
  recentRequests(sessionId: string, method: string, limit = 50): ExchangeRow[] {
    const rows = this.stmt(
      `SELECT * FROM exchanges WHERE session_id = ? AND method = ? AND direction = 'c2s' AND response IS NOT NULL
       ORDER BY ts DESC LIMIT ?`,
    ).all(sessionId, method, limit) as Row[];
    return rows.map(toExchange);
  }

  /** Find the recorded response for the exact params, falling back to the newest for that tool. */
  findRecordedResponse(sessionId: string, method: string, params: unknown, tool?: string | null): ExchangeRow | null {
    const candidates = this.recentRequests(sessionId, method, 200).filter((r) => !tool || r.tool === tool);
    for (const c of candidates) {
      try {
        const parsed = JSON.parse(c.request) as { params?: unknown };
        if (sameParams(parsed.params, params)) {
          return c;
        }
      } catch {
        // Truncated request: cannot compare.
      }
    }
    return candidates[0] ?? null;
  }

  queryExchanges(filter: ExchangeFilter): Page<ExchangeSummary> {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sessionId) {
      where.push('e.session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.name) {
      where.push('e.session_name = ?');
      params.push(filter.name);
    }
    if (filter.method) {
      where.push('e.method = ?');
      params.push(filter.method);
    }
    if (filter.origin !== 'all') {
      where.push('e.origin = ?');
      params.push(filter.origin ?? 'live');
    }
    switch (filter.status) {
      case 'ok':
        where.push("e.status = 'success'");
        break;
      case 'error':
        where.push("e.status IN ('error','isError','aborted')");
        break;
      case 'pending':
        where.push("e.status = 'pending'");
        break;
      default:
        break;
    }
    if (filter.since) {
      where.push('e.ts >= ?');
      params.push(filter.since);
    }
    if (filter.q) {
      const like = `%${escapeLike(filter.q)}%`;
      where.push(
        "(e.tool LIKE ? ESCAPE '\\' OR e.preview LIKE ? ESCAPE '\\' OR e.error LIKE ? ESCAPE '\\' OR e.method LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like);
    }
    if (filter.before) {
      where.push('(e.ts < ? OR (e.ts = ? AND e.id < ?))');
      params.push(filter.before.ts, filter.before.ts, filter.before.id);
    }
    const sql = `SELECT e.id, e.session_id, e.session_name, e.seq, e.ts, e.direction, e.method, e.rpc_id, e.tool, e.status,
                        e.duration_ms, e.preview, e.result_preview, e.error, e.truncated, e.request_bytes, e.response_bytes,
                        e.origin, e.replay_of, e.updated_at, s.mode AS session_mode, s.ended_at AS session_ended_at
                 FROM exchanges e JOIN sessions s ON s.id = e.session_id
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY e.ts DESC, e.id DESC LIMIT ?`;
    params.push(filter.limit + 1);
    const rows = this.stmt(sql).all(...params) as Row[];
    const hasMore = rows.length > filter.limit;
    const items = rows.slice(0, filter.limit).map(toSummary);
    const last = items.at(-1);
    return {
      items,
      next: hasMore && last ? { ts: last.ts, id: last.id } : null,
    };
  }

  latency(opts: { name?: string; sessionId?: string; since?: number } = {}): LatencyStat {
    const where: string[] = ["method = 'tools/call'", "origin = 'live'"];
    const params: (string | number)[] = [];
    if (opts.name) {
      where.push('session_name = ?');
      params.push(opts.name);
    }
    if (opts.sessionId) {
      where.push('session_id = ?');
      params.push(opts.sessionId);
    }
    if (opts.since) {
      where.push('ts >= ?');
      params.push(opts.since);
    }
    const rows = this.stmt(`SELECT status, duration_ms FROM exchanges WHERE ${where.join(' AND ')}`).all(
      ...params,
    ) as Row[];
    const durations: number[] = [];
    let errors = 0;
    let pending = 0;
    for (const r of rows) {
      const status = String(r['status']);
      if (status === 'pending') {
        pending++;
      }
      if (ERROR_STATUSES.includes(status as ExchangeStatus)) {
        errors++;
      }
      const d = num(r['duration_ms']);
      if (d !== null && status !== 'pending' && status !== 'aborted') {
        durations.push(d);
      }
    }
    durations.sort((a, b) => a - b);
    const at = (p: number): number | null => {
      if (durations.length === 0) {
        return null;
      }
      const idx = Math.min(durations.length - 1, Math.ceil(p * durations.length) - 1);
      return durations[Math.max(0, idx)] ?? null;
    };
    const sum = durations.reduce((a, b) => a + b, 0);
    return {
      count: rows.length,
      errors,
      pending,
      avg: durations.length ? sum / durations.length : null,
      p50: at(0.5),
      p95: at(0.95),
      max: durations.length ? durations[durations.length - 1]! : null,
    };
  }

  // ---- events -----------------------------------------------------------------------------

  insertEvent(row: EventRow): void {
    this.tx(() => {
      this.stmt(
        `INSERT INTO events (id, session_id, session_name, seq, ts, kind, direction, method, level, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(row.id, row.sessionId, row.sessionName, row.seq, row.ts, row.kind, row.direction, row.method, row.level, row.data);
      this.change(row.ts, row.sessionId, null, 'event');
    });
  }

  listEvents(filter: ListEventsFilter): Page<EventRow> {
    const where: string[] = ['session_id = ?'];
    const params: (string | number)[] = [filter.sessionId];
    if (filter.minTs !== undefined) {
      where.push('ts >= ?');
      params.push(filter.minTs);
    }
    if (filter.maxTs !== undefined) {
      where.push('ts <= ?');
      params.push(filter.maxTs);
    }
    if (filter.kinds && filter.kinds.length > 0) {
      where.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
      params.push(...filter.kinds);
    }
    if (filter.before) {
      where.push('(ts < ? OR (ts = ? AND id < ?))');
      params.push(filter.before.ts, filter.before.ts, filter.before.id);
    }
    params.push(filter.limit + 1);
    const rows = this.stmt(
      `SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`,
    ).all(...params) as Row[];
    const hasMore = rows.length > filter.limit;
    const items = rows.slice(0, filter.limit).map(toEvent);
    const last = items.at(-1);
    return { items, next: hasMore && last ? { ts: last.ts, id: last.id } : null };
  }

  // ---- change feed ------------------------------------------------------------------------

  changesSince(seq: number, limit = 5000): ChangeBatch {
    const rows = this.stmt(
      'SELECT seq, session_id, exchange_id, kind FROM changes WHERE seq > ? ORDER BY seq LIMIT ?',
    ).all(seq, limit) as Row[];
    const sessionIds = new Set<string>();
    const exchangeIds = new Set<string>();
    const counts = { exchange: 0, event: 0, session: 0 };
    let max = seq;
    for (const r of rows) {
      max = Math.max(max, Number(r['seq']));
      sessionIds.add(String(r['session_id']));
      const kind = String(r['kind']) as keyof typeof counts;
      counts[kind]++;
      if (typeof r['exchange_id'] === 'string') {
        exchangeIds.add(r['exchange_id']);
      }
    }
    return { seq: max, sessionIds: [...sessionIds], exchangeIds: [...exchangeIds], counts };
  }

  currentSeq(): number {
    const row = this.stmt('SELECT COALESCE(MAX(seq), 0) AS seq FROM changes').get() as Row;
    return Number(row['seq']);
  }

  pruneChanges(beforeTs: number): void {
    this.stmt('DELETE FROM changes WHERE ts < ?').run(beforeTs);
  }

  // ---- deletion ---------------------------------------------------------------------------

  clearAll(): void {
    this.tx(() => {
      this.db.exec('DELETE FROM exchanges; DELETE FROM events; DELETE FROM sessions; DELETE FROM changes;');
    });
  }

  /** Drop sessions that ended before `beforeTs`. Exchanges and events cascade. */
  prune(beforeTs: number): number {
    const result = this.tx(() => this.stmt('DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?').run(beforeTs));
    this.pruneChanges(Date.now() - 24 * 60 * 60 * 1000);
    return Number(result.changes);
  }

  /** Delete sessions by id, by server name, or all of them. */
  deleteSessions(where: { sessionId?: string; name?: string } = {}): number {
    if (!where.sessionId && !where.name) {
      this.clearAll();
      return this.countSessions();
    }
    const sql = where.sessionId
      ? 'DELETE FROM sessions WHERE id = ?'
      : 'DELETE FROM sessions WHERE name = ?';
    const arg = where.sessionId ?? where.name!;
    const before = this.countSessions();
    this.stmt(sql).run(arg);
    this.pruneChanges(Date.now() - 60_000);
    return before - this.countSessions();
  }

  countSessions(): number {
    const row = this.stmt('SELECT COUNT(*) AS n FROM sessions').get() as Row;
    return Number(row['n']);
  }
}
