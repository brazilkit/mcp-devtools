import type {
  EventRow,
  ExchangeRow,
  ExchangeStatus,
  LatencyStat,
  Page,
  ServerStat,
  SessionListItem,
  SessionMode,
  SessionRow,
} from '../store/types.ts';

// Re-exported so the web UI has a single place to import the API's vocabulary from.
export type {
  Cursor,
  Direction,
  EventKind,
  EventLevel,
  EventRow,
  ExchangeRow,
  ExchangeStatus,
  ExchangeSummary,
  LatencyStat,
  Origin,
  Page,
  ServerStat,
  SessionListItem,
  SessionMode,
  SessionRow,
  StatusFilter,
  UpstreamConfig,
} from '../store/types.ts';

export interface ServerView extends ServerStat {
  /** Configured in the running hub (false for servers only seen in old recordings). */
  configured: boolean;
  transport?: 'stdio' | 'http' | 'sse';
  live: number;
}

/** A session as the panel serves it: `upstream` is stripped because it can hold env vars and auth headers. */
export type PublicSession = Omit<SessionRow, 'upstream'>;

export interface SessionView extends Omit<SessionListItem, 'upstream'> {
  live: boolean;
}

export interface OverviewResponse {
  servers: ServerView[];
  latency: LatencyStat;
  sessions: SessionView[];
  hub: { mode: 'hub' | 'ui'; port: number; servers: string[] };
  dbPath: string;
  now: number;
}

export interface HealthResponse {
  ok: true;
  version: string;
  mode: 'hub' | 'ui';
  pid: number;
  port: number;
}

export interface SessionDetailResponse {
  session: SessionView;
  latency: LatencyStat;
}

export interface ExchangeDetailResponse {
  exchange: ExchangeRow;
  session: PublicSession;
  sessionMode: SessionMode;
  /** Notifications, stderr and transport events around the call. */
  events: EventRow[];
  /** Input schema of the tool, when a recorded tools/list defines it. */
  toolSchema: Record<string, unknown> | null;
}

export interface UpdatesResponse {
  seq: number;
  sessionIds: string[];
  exchangeIds: string[];
  counts: { exchange: number; event: number; session: number };
  now: number;
}

export interface ReplayRequestBody {
  exchangeId: string;
  params?: unknown;
  timeoutMs?: number;
}

export interface ReplayResponse {
  original: ExchangeRow;
  replay: ExchangeRow;
  sessionId: string;
}

export interface ClearRequestBody {
  all?: boolean;
  sessionId?: string;
  name?: string;
}
