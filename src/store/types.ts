export type Direction = 'c2s' | 's2c';
export type ExchangeStatus = 'pending' | 'success' | 'error' | 'isError' | 'aborted';
export type Origin = 'live' | 'replay';
export type SessionMode = 'stdio' | 'http' | 'replay' | 'mock';

/** How to reach the real server behind a recorded session. */
export type UpstreamConfig =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: 'http'; url: string; headers?: Record<string, string> }
  | { type: 'sse'; url: string; headers?: Record<string, string> };

export interface SessionRow {
  id: string;
  /** Server name: config key, --name, or derived from the command. */
  name: string;
  mode: SessionMode;
  /** "<name> <version>" announced by the client in `initialize`. */
  client: string | null;
  /** "<name> <version>" announced by the server in its `initialize` result. */
  server: string | null;
  protocolVersion: string | null;
  /** JSON-encoded UpstreamConfig. Used by replay; never included in exports. */
  upstream: string | null;
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
  pid: number | null;
  /** For replay sessions: the session whose exchange was replayed. */
  parentId: string | null;
}

export interface ExchangeRow {
  id: string;
  sessionId: string;
  sessionName: string;
  seq: number;
  /** Time the request was first seen by the proxy. */
  ts: number;
  direction: Direction;
  method: string;
  rpcId: string | null;
  /** Tool/prompt name or resource URI, when the method addresses one. */
  tool: string | null;
  status: ExchangeStatus;
  durationMs: number | null;
  request: string;
  response: string | null;
  /** One-line preview of the request params. */
  preview: string | null;
  /** One-line preview of the response. */
  resultPreview: string | null;
  /** Short human-readable error, if the exchange failed. */
  error: string | null;
  /** Bit 1: request truncated, bit 2: response truncated. */
  truncated: number;
  requestBytes: number;
  responseBytes: number | null;
  origin: Origin;
  /** For replays: the exchange that was replayed. */
  replayOf: string | null;
  updatedAt: number;
}

/** List rows never carry the bodies. */
export type ExchangeSummary = Omit<ExchangeRow, 'request' | 'response'> & {
  sessionMode: SessionMode;
  sessionEndedAt: number | null;
};

export type EventKind = 'notification' | 'stderr' | 'raw' | 'lifecycle' | 'transport' | 'orphan';
export type EventLevel = 'info' | 'warn' | 'error';

export interface EventRow {
  id: string;
  sessionId: string;
  sessionName: string;
  seq: number;
  ts: number;
  kind: EventKind;
  direction: Direction | null;
  method: string | null;
  level: EventLevel | null;
  data: string;
}

export type StatusFilter = 'all' | 'ok' | 'error' | 'pending';

export interface ExchangeFilter {
  sessionId?: string;
  /** Server name. */
  name?: string;
  /** Exact method; omit for every method. */
  method?: string;
  status?: StatusFilter;
  /** Substring search over tool, preview, error and method. */
  q?: string;
  /** Defaults to 'live'. */
  origin?: Origin | 'all';
  limit: number;
  /** Keyset cursor: return rows strictly older than this row. */
  before?: { ts: number; id: string };
  since?: number;
}

export interface Cursor {
  ts: number;
  id: string;
}

export interface Page<T> {
  items: T[];
  next: Cursor | null;
}

export interface SessionListItem extends SessionRow {
  calls: number;
  errors: number;
  lastTs: number | null;
}

export interface ServerStat {
  name: string;
  sessions: number;
  liveSessions: number;
  calls: number;
  errors: number;
  lastTs: number | null;
}

export interface LatencyStat {
  count: number;
  errors: number;
  pending: number;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

export interface ChangeBatch {
  seq: number;
  sessionIds: string[];
  exchangeIds: string[];
  counts: { exchange: number; event: number; session: number };
}
