/** Thin client for the panel's JSON API. */

export type * from '../../src/panel/api-types.ts';
import type {
  EventRow,
  ExchangeDetailResponse,
  ExchangeSummary,
  HealthResponse,
  OverviewResponse,
  Page,
  ReplayResponse,
  UpdatesResponse,
} from '../../src/panel/api-types.ts';

export class ApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, message, body);
  }
  return body as T;
}

export interface ExchangeQuery {
  name?: string | null;
  session?: string | null;
  method?: string;
  status?: string;
  q?: string;
  origin?: string;
  limit?: number;
  before?: { ts: number; id: string };
}

export function exchangeParams(query: ExchangeQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.name) {
    params.set('name', query.name);
  }
  if (query.session) {
    params.set('session', query.session);
  }
  if (query.method && query.method !== 'all') {
    params.set('method', query.method);
  }
  if (query.status && query.status !== 'all') {
    params.set('status', query.status);
  }
  if (query.q?.trim()) {
    params.set('q', query.q.trim());
  }
  if (query.origin && query.origin !== 'live') {
    params.set('origin', query.origin);
  }
  if (query.limit) {
    params.set('limit', String(query.limit));
  }
  if (query.before) {
    params.set('before', `${query.before.ts}:${query.before.id}`);
  }
  return params;
}

export const api = {
  health(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/health');
  },
  overview(name?: string | null): Promise<OverviewResponse> {
    const params = new URLSearchParams();
    if (name) {
      params.set('name', name);
    }
    return request<OverviewResponse>(`/api/overview?${params}`);
  },
  exchanges(query: ExchangeQuery): Promise<Page<ExchangeSummary>> {
    return request<Page<ExchangeSummary>>(`/api/exchanges?${exchangeParams(query)}`);
  },
  exchange(id: string): Promise<ExchangeDetailResponse> {
    return request<ExchangeDetailResponse>(`/api/exchanges/${encodeURIComponent(id)}`);
  },
  events(sessionId: string, before?: { ts: number; id: string }): Promise<Page<EventRow>> {
    const params = new URLSearchParams({ session: sessionId, limit: '100' });
    if (before) {
      params.set('before', `${before.ts}:${before.id}`);
    }
    return request<Page<EventRow>>(`/api/events?${params}`);
  },
  updates(since: number): Promise<UpdatesResponse> {
    return request<UpdatesResponse>(`/api/updates?since=${since}`);
  },
  replay(body: { exchangeId: string; params?: unknown; timeoutMs?: number }): Promise<ReplayResponse> {
    return request<ReplayResponse>('/api/replay', jsonPost(body));
  },
  clear(body: { all?: boolean; name?: string; sessionId?: string }): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>('/api/clear', jsonPost(body));
  },
};

function jsonPost(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

/** Download URL for an export that matches what the list currently shows. */
export function exportUrl(query: ExchangeQuery, format: 'json' | 'markdown', opts: { redact: boolean }): string {
  const params = exchangeParams(query);
  params.delete('limit');
  params.delete('before');
  params.set('format', format);
  if (!opts.redact) {
    params.set('redact', '0');
  }
  return `/api/export?${params}`;
}
