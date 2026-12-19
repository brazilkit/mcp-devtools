import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Cursor, type ExchangeDetailResponse, type ExchangeQuery, type ExchangeSummary, type OverviewResponse } from './api.ts';
import { StatusPill } from './bits.tsx';
import { Detail } from './Detail.tsx';
import { ExportMenu } from './ExportMenu.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Waterfall } from './Waterfall.tsx';
import { durationPct, formatClock, formatDuration, percent } from './format.ts';
import { useDebounced } from './hooks.ts';

const PAGE = 100;
const REFRESH_CAP = 500;

interface Filters {
  name: string | null;
  sessionId: string | null;
  method: string;
  status: string;
  q: string;
  origin: 'live' | 'all';
}

const DEFAULT_FILTERS: Filters = { name: null, sessionId: null, method: 'tools/call', status: 'all', q: '', origin: 'live' };

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function App() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [items, setItems] = useState<ExchangeSummary[]>([]);
  const [next, setNext] = useState<Cursor | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ExchangeDetailResponse | null>(null);
  const [live, setLive] = useState(true);
  const [view, setView] = useState<'list' | 'waterfall'>('list');
  const [now, setNow] = useState(() => Date.now());

  const search = useDebounced(filters.q, 250);
  const query = useMemo<ExchangeQuery>(
    () => ({ name: filters.name, session: filters.sessionId, method: filters.method, status: filters.status, q: search, origin: filters.origin }),
    [filters.name, filters.sessionId, filters.method, filters.status, filters.origin, search],
  );

  const seq = useRef(-1);
  const requestId = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const loadOverview = useCallback(async (): Promise<void> => {
    try {
      setOverview(await api.overview(query.name));
      setConnectionError(null);
    } catch (err) {
      setConnectionError(describe(err));
    }
  }, [query.name]);

  /** Reload from the newest row. `keep` refetches as many rows as are already shown. */
  const loadFirst = useCallback(
    async (keep: boolean): Promise<void> => {
      const id = ++requestId.current;
      setLoading(true);
      try {
        const limit = keep ? Math.min(Math.max(itemsRef.current.length, PAGE), REFRESH_CAP) : PAGE;
        const page = await api.exchanges({ ...query, limit });
        if (id !== requestId.current) {
          return;
        }
        setItems(page.items);
        setNext(page.next);
        setConnectionError(null);
      } catch (err) {
        if (id === requestId.current) {
          setConnectionError(describe(err));
        }
      } finally {
        if (id === requestId.current) {
          setLoading(false);
        }
      }
    },
    [query],
  );

  const loadMore = useCallback(async (): Promise<void> => {
    if (!next) {
      return;
    }
    try {
      const page = await api.exchanges({ ...query, limit: PAGE, before: next });
      setItems((list) => [...list, ...page.items.filter((item) => !list.some((existing) => existing.id === item.id))]);
      setNext(page.next);
    } catch (err) {
      setConnectionError(describe(err));
    }
  }, [query, next]);

  const loadDetail = useCallback(async (id: string): Promise<void> => {
    try {
      setDetail(await api.exchange(id));
    } catch {
      setDetail(null);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
    void loadFirst(false);
  }, [loadOverview, loadFirst]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // Live mode: poll the change feed, then refresh whatever it says moved.
  useEffect(() => {
    if (!live) {
      return;
    }
    let tick = 0;
    const poll = async (): Promise<void> => {
      setNow(Date.now());
      tick++;
      if (document.hidden) {
        return;
      }
      const overviewDue = tick % 3 === 0;
      try {
        const updates = await api.updates(Math.max(seq.current, 0));
        if (seq.current === -1) {
          seq.current = updates.seq;
          return;
        }
        if (updates.seq > seq.current) {
          seq.current = updates.seq;
          if (updates.counts.exchange + updates.counts.session > 0) {
            await loadOverview();
            await loadFirst(true);
            if (selectedId && updates.exchangeIds.includes(selectedId)) {
              await loadDetail(selectedId);
            }
            return;
          }
        }
        if (overviewDue) {
          await loadOverview();
        }
      } catch (err) {
        setConnectionError(describe(err));
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => clearInterval(timer);
  }, [live, loadOverview, loadFirst, loadDetail, selectedId]);

  const pickServer = (name: string | null): void => setFilters((f) => ({ ...f, name, sessionId: null }));
  const pickSession = (session: { id: string; name: string } | null): void =>
    setFilters((f) => (session ? { ...f, sessionId: session.id, name: session.name } : { ...f, sessionId: null }));
  const patch = (p: Partial<Filters>): void => setFilters((f) => ({ ...f, ...p }));

  const select = useCallback((id: string | null): void => {
    setSelectedId(id);
    requestAnimationFrame(() => {
      document.querySelector('.row[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    });
  }, []);

  const onListKey = (event: React.KeyboardEvent): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    event.preventDefault();
    const index = items.findIndex((item) => item.id === selectedId);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const target = index === -1 ? (step === 1 ? 0 : items.length - 1) : Math.min(items.length - 1, Math.max(0, index + step));
    if (items[target]) {
      select(items[target]!.id);
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (event.key === 'Escape' && selectedId) {
        setSelectedId(null);
      } else if (event.key === '/' && !typing) {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('.search input')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId]);

  const clearRecordings = async (): Promise<void> => {
    const scope = filters.name ? `all recordings of "${filters.name}"` : 'all recordings';
    if (!window.confirm(`Delete ${scope}? This cannot be undone.`)) {
      return;
    }
    try {
      await api.clear(filters.name ? { name: filters.name } : { all: true });
      select(null);
      await Promise.all([loadOverview(), loadFirst(false)]);
    } catch (err) {
      setConnectionError(describe(err));
    }
  };

  const latency = overview?.latency ?? null;
  const totalCalls = overview?.servers.reduce((n, s) => n + s.calls, 0) ?? 0;
  const anyLive = overview?.servers.some((s) => s.live > 0) ?? false;
  const showOnboarding = !loading && items.length === 0 && totalCalls === 0 && !filters.q && filters.method === 'tools/call';
  const maxMs = latency?.max ?? 0;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden>
            ◉
          </span>
          <span>MCP DevTools</span>
          {live && anyLive && <span className="live-tag">live</span>}
        </div>
        <div className="stats" title={filters.name ? `Stats for ${filters.name}` : 'Stats across all servers'}>
          <div className="stat">
            <span className="stat-value">{latency ? latency.count.toLocaleString() : '—'}</span>
            <span className="stat-label">calls</span>
          </div>
          <div className={`stat ${latency && latency.errors > 0 ? 'bad' : ''}`}>
            <span className="stat-value">{latency ? latency.errors.toLocaleString() : '—'}</span>
            <span className="stat-label">failed{latency ? ` · ${percent(latency.errors, latency.count)}` : ''}</span>
          </div>
          <div className="stat">
            <span className="stat-value">{latency && latency.pending > 0 ? latency.pending : '—'}</span>
            <span className="stat-label">in flight</span>
          </div>
          <div className="stat">
            <span className="stat-value">{formatDuration(latency?.p50 ?? null)}</span>
            <span className="stat-label">p50</span>
          </div>
          <div className="stat">
            <span className="stat-value">{formatDuration(latency?.p95 ?? null)}</span>
            <span className="stat-label">p95</span>
          </div>
          <div className="stat">
            <span className="stat-value">{formatDuration(latency?.max ?? null)}</span>
            <span className="stat-label">max</span>
          </div>
        </div>
        <div className="actions">
          <button className="icon-btn" onClick={() => setLive((l) => !l)} title={live ? 'Pause live updates' : 'Resume live updates'} aria-label={live ? 'Pause live updates' : 'Resume live updates'}>
            {live ? '⏸' : '▶'}
          </button>
          <ExportMenu query={query} />
          <button className="btn" onClick={() => void clearRecordings()} title={filters.name ? `Delete all recordings of ${filters.name}` : 'Delete every recording'}>
            Clear…
          </button>
        </div>
      </header>

      {connectionError && <div className="banner">Cannot reach the panel API: {connectionError}</div>}

      <div className={`body${detail ? ' has-detail' : ''}`}>
        <Sidebar
          servers={overview?.servers ?? []}
          sessions={overview?.sessions ?? []}
          activeName={filters.name}
          activeSession={filters.sessionId}
          showReplays={filters.origin === 'all'}
          now={now}
          onPickServer={pickServer}
          onPickSession={pickSession}
        />

        <main className="main">
          <div className="toolbar">
            <select value={filters.method} onChange={(e) => patch({ method: e.target.value })} aria-label="Method">
              <option value="tools/call">Tool calls</option>
              <option value="all">All messages</option>
            </select>
            <select value={filters.status} onChange={(e) => patch({ status: e.target.value })} aria-label="Status">
              <option value="all">Any status</option>
              <option value="ok">Succeeded</option>
              <option value="error">Failed</option>
              <option value="pending">In flight</option>
            </select>
            <label className="search">
              <input
                type="search"
                placeholder="Search tool, args, error…  ( / )"
                value={filters.q}
                onChange={(e) => patch({ q: e.target.value })}
                spellCheck={false}
              />
            </label>
            <label className="check">
              <input type="checkbox" checked={filters.origin === 'all'} onChange={(e) => patch({ origin: e.target.checked ? 'all' : 'live' })} />
              include replays
            </label>
            {filters.sessionId && (
              <button className="chip" onClick={() => pickSession(null)} title="Stop filtering by session">
                session {filters.sessionId.slice(-8)} ✕
              </button>
            )}
            <div className="spacer" />
            <div className="segmented" role="tablist" aria-label="View">
              <button role="tab" aria-selected={view === 'list'} className={view === 'list' ? 'active' : ''} onClick={() => setView('list')}>
                List
              </button>
              <button role="tab" aria-selected={view === 'waterfall'} className={view === 'waterfall' ? 'active' : ''} onClick={() => setView('waterfall')}>
                Waterfall
              </button>
            </div>
            <span className="muted count">
              {loading ? 'loading…' : `${items.length}${next ? '+' : ''}`}
            </span>
          </div>

          <div className="content" tabIndex={0} onKeyDown={onListKey}>
            {showOnboarding ? (
              <div className="empty onboarding">
                <h2>Nothing recorded yet</h2>
                <p>Put the proxy between an MCP client and its server. Recordings from every proxy show up here.</p>
                <ol>
                  <li>
                    <strong>Wrap one server, no config.</strong> In the client's MCP config, prefix the server command:
                    <pre>mcp-devtools run -- npx -y your-mcp-server</pre>
                  </li>
                  <li>
                    <strong>Or proxy everything through a hub.</strong>
                    <pre>
                      mcp-devtools import --client cursor{'\n'}
                      mcp-devtools start{'\n'}
                      mcp-devtools use --client cursor
                    </pre>
                  </li>
                </ol>
                <p className="muted">This panel already works: anything recorded elsewhere is read from the same local database.</p>
              </div>
            ) : view === 'waterfall' ? (
              <>
                <Waterfall items={items} selectedId={selectedId} onSelect={select} />
                {!loading && items.length === 0 && <div className="empty small pad">No calls match these filters.</div>}
              </>
            ) : (
              <>
                <div className="list" role="listbox" aria-label="Recorded calls">
                  <div className="row head" aria-hidden>
                    <span className="cell time">time</span>
                    <span className="cell bar" />
                    <span className="cell target">tool / method</span>
                    <span className="cell preview">arguments · result</span>
                    <span className="cell status">status</span>
                    <span className="cell ms">duration</span>
                    <span className="cell server">server</span>
                  </div>
                  {items.map((item) => (
                    <button
                      key={item.id}
                      role="option"
                      aria-selected={item.id === selectedId}
                      className="row"
                      data-selected={item.id === selectedId}
                      data-status={item.status}
                      onClick={() => select(item.id)}
                      title={`${item.tool ?? item.method}\n${item.preview ?? ''}${item.resultPreview ? `\n→ ${item.resultPreview}` : ''}`}
                    >
                      <span className="cell time">{formatClock(item.ts)}</span>
                      <span className="cell bar">
                        <i className={`fill st-${item.status}`} style={{ width: `${durationPct(item.durationMs, maxMs)}%` }} />
                      </span>
                      <span className="cell target">
                        <span className="dir" title={item.direction === 'c2s' ? 'client → server' : 'server → client'}>
                          {item.direction === 'c2s' ? '→' : '←'}
                        </span>
                        <span className="tool">{item.tool ?? item.method}</span>
                        {item.tool && <span className="method">{item.method}</span>}
                        {item.origin === 'replay' && <span className="tag">replay</span>}
                      </span>
                      <span className={`cell preview ${item.error ? 'bad' : ''}`}>{item.error ?? item.preview ?? ''}</span>
                      <span className="cell status">
                        <StatusPill status={item.status} />
                      </span>
                      <span className="cell ms">{formatDuration(item.durationMs)}</span>
                      <span className="cell server">{item.sessionName}</span>
                    </button>
                  ))}
                  {!loading && items.length === 0 && <div className="empty small pad">No calls match these filters.</div>}
                  {next && (
                    <button className="load-more" onClick={() => void loadMore()}>
                      Load older calls
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </main>

        {detail && <Detail detail={detail} onClose={() => setSelectedId(null)} onOpen={select} />}
      </div>
    </div>
  );
}
