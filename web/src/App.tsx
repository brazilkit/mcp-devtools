import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { animate, stagger, type Tickable } from 'animejs';
import { api, type Cursor, type ExchangeDetailResponse, type ExchangeQuery, type ExchangeSummary, type OverviewResponse } from './api.ts';
import { StatusPill } from './bits.tsx';
import { Detail } from './Detail.tsx';
import { ExportMenu } from './ExportMenu.tsx';
import { Icon, LogoMark } from './icons.tsx';
import {
  MOTION,
  countUp,
  enter,
  flash,
  handOff,
  installLoops,
  installPress,
  reducedMotion,
  reveal,
  shellEnter,
  useMotion,
} from './motion.ts';
import { Onboarding } from './Onboarding.tsx';
import { Select } from './Select.tsx';
import { Sidebar } from './Sidebar.tsx';
import { Waterfall } from './Waterfall.tsx';
import { durationPct, formatClock, formatDuration, percent, timeAgo } from './format.ts';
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

const FAILED: ReadonlySet<string> = new Set(['error', 'isError', 'aborted']);

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type NumberFormat = (value: number) => string;

/** A header readout. It counts up to its value when the overview arrives, then tweens whenever that value changes. */
function Stat({ value, label, format = String, bad = false }: { value: number | null; label: string; format?: NumberFormat; bad?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  const tween = useRef<Tickable | null>(null);
  // React never rewrites this text: every figure after the first render comes from the tween.
  const [text] = useState(() => (value === null ? '—' : reducedMotion() ? format(value) : '0'));

  useEffect(() => {
    const el = ref.current;
    if (el === null) {
      return;
    }
    if (value === null) {
      handOff(tween.current);
      tween.current = null;
      shown.current = null;
      el.textContent = '—';
      return;
    }
    const from = shown.current;
    shown.current = value;
    if (from === value) {
      return;
    }
    if (from === null) {
      tween.current = countUp(el, 0, value, format, MOTION.metricCount.duration, tween.current);
      return;
    }
    tween.current = countUp(el, from, value, format, MOTION.statTween.duration, tween.current);
    flash(el, getComputedStyle(document.documentElement).getPropertyValue('--accent-text').trim());
  }, [value, format]);

  return (
    <div className={`stat${bad ? ' bad' : ''}`}>
      <span className="stat-value" ref={ref}>
        {text}
      </span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

function Hint({ keys, children }: { keys: string; children: ReactNode }) {
  return (
    <span className="hint">
      <kbd className="kbd">{keys}</kbd>
      {children}
    </span>
  );
}

export default function App() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [items, setItems] = useState<ExchangeSummary[]>([]);
  const [next, setNext] = useState<Cursor | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ExchangeDetailResponse | null>(null);
  const [live, setLive] = useState(true);
  const [view, setView] = useState<'list' | 'waterfall'>('list');
  const [now, setNow] = useState(() => Date.now());

  const appRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const entered = useRef(new WeakSet<Element>());
  const glider = useRef<Tickable | null>(null);
  const picked = useRef<string | null>(null);
  const leaving = useRef<Tickable | null>(null);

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
        setLoadedAt(Date.now());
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

  useEffect(() => {
    api
      .health()
      .then((health) => setVersion(health.version))
      .catch(() => undefined);
  }, []);

  // Relative times keep counting while live updates are paused.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Live mode: poll the change feed, then refresh whatever it says moved.
  useEffect(() => {
    if (!live) {
      return;
    }
    let tick = 0;
    const poll = async (): Promise<void> => {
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

  // The shell assembles on load; loops and press feedback live for as long as the panel does.
  useMotion(appRef, shellEnter, []);
  useMotion(
    appRef,
    (scope) => {
      const stopLoops = installLoops(scope);
      const stopPress = installPress(scope);
      return () => {
        stopLoops();
        stopPress();
      };
    },
    [],
  );

  // Rows that just arrived rise in with a stagger; their duration bars grow from the left a beat later.
  useEffect(() => {
    const root = listRef.current;
    if (root === null) {
      return;
    }
    const fresh = Array.from(root.querySelectorAll<HTMLElement>('.row:not(.head)')).filter((row) => !entered.current.has(row));
    for (const row of fresh) {
      entered.current.add(row);
    }
    if (fresh.length === 0 || reducedMotion()) {
      return;
    }
    const batch = fresh.slice(0, MOTION.rowEnter.cap);
    const fills = batch.map((row) => row.querySelector<HTMLElement>('.fill')).filter((fill): fill is HTMLElement => fill !== null);
    const rows = MOTION.rowEnter;
    const bars = MOTION.barGrow;
    enter(batch, { distance: 6, delay: stagger(rows.stagger, { start: 20 }), duration: rows.duration, ease: rows.ease });
    reveal(animate(fills, { scaleX: [0, 1], delay: stagger(bars.stagger, { start: 120 }), duration: bars.duration, ease: bars.ease }));
  }, [items, view]);

  // One marker glides to the selected row. A new selection glides; rows shifting under a live update only re-seat it.
  useEffect(() => {
    const root = listRef.current;
    const marker = selRef.current;
    if (root === null || marker === null) {
      return;
    }
    const glide = selectedId !== null && picked.current !== selectedId;
    const row = selectedId === null ? null : root.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(selectedId)}"]`);
    picked.current = selectedId;
    handOff(glider.current);
    if (row === null) {
      if (reducedMotion()) {
        marker.style.opacity = '0';
        return;
      }
      glider.current = animate(marker, { opacity: 0, duration: 120, ease: 'out(2)' });
      return;
    }
    marker.style.opacity = '1';
    if (reducedMotion()) {
      glider.current = null;
      marker.style.transform = `translateY(${row.offsetTop}px)`;
      return;
    }
    glider.current = glide
      ? animate(marker, { y: row.offsetTop, ease: MOTION.selectGlide })
      : animate(marker, { y: row.offsetTop, duration: 1, ease: 'linear' });
  }, [selectedId, items, view]);

  const pickServer = (name: string | null): void => setFilters((f) => ({ ...f, name, sessionId: null }));
  const pickSession = (session: { id: string; name: string } | null): void =>
    setFilters((f) => (session ? { ...f, sessionId: session.id, name: session.name } : { ...f, sessionId: null }));
  const patch = (p: Partial<Filters>): void => setFilters((f) => ({ ...f, ...p }));

  /** The inspector slides out before it leaves the layout, so the list never jumps under it. */
  const leave = useCallback((): void => {
    const el = detailRef.current;
    handOff(leaving.current);
    leaving.current = null;
    if (el === null || reducedMotion()) {
      setSelectedId(null);
      return;
    }
    leaving.current = animate(el, { x: 24, opacity: 0, duration: 180, ease: 'in(2)', onComplete: () => setSelectedId(null) });
  }, []);

  const select = useCallback(
    (id: string | null): void => {
      if (id === null) {
        leave();
        return;
      }
      const el = detailRef.current;
      if (leaving.current !== null && el !== null) {
        // Picked again while it was closing: bring it back instead of waiting for the exit.
        handOff(leaving.current);
        leaving.current = null;
        if (!reducedMotion()) {
          animate(el, { x: 0, opacity: 1, duration: MOTION.inspectorEnter.duration, ease: MOTION.inspectorEnter.ease });
        }
      }
      setSelectedId(id);
      requestAnimationFrame(() => {
        document.querySelector('.row[data-selected="true"], .wf-bar[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
      });
    },
    [leave],
  );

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
        leave();
      } else if (event.key === '/' && !typing) {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('.search input')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, leave]);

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
  const failedShown = items.filter((item) => FAILED.has(item.status)).length;
  // The row's session column names the client that made the call; the server is one click away in the rail.
  const clients = useMemo(() => new Map((overview?.sessions ?? []).map((session) => [session.id, session.client ?? session.name])), [overview]);

  const stats: Array<{ key: string; value: number | null; label: string; format?: NumberFormat; bad?: boolean }> = [
    { key: 'calls', value: latency?.count ?? null, label: 'calls' },
    {
      key: 'failed',
      value: latency?.errors ?? null,
      label: latency && latency.count > 0 ? `failed · ${percent(latency.errors, latency.count)}` : 'failed',
      bad: (latency?.errors ?? 0) > 0,
    },
    { key: 'pending', value: latency?.pending ?? null, label: 'in flight' },
    { key: 'p50', value: latency?.p50 ?? null, label: 'p50', format: formatDuration },
    { key: 'p95', value: latency?.p95 ?? null, label: 'p95', format: formatDuration },
    { key: 'max', value: latency?.max ?? null, label: 'max', format: formatDuration },
  ];

  return (
    <div className="app" ref={appRef}>
      <header className="top">
        <div className="brand">
          <LogoMark />
          <span className="wordmark">MCP DevTools</span>
          {version && <span className="ver">v{version}</span>}
          {live && anyLive && (
            <span className="live">
              <i className="dot live" aria-hidden />
              LIVE
            </span>
          )}
        </div>
        <div className="stats" title={filters.name ? `Stats for ${filters.name}` : 'Stats across all servers'}>
          {stats.map((stat, index) => (
            <Fragment key={stat.key}>
              {index > 0 && <i className="stat-sep" aria-hidden />}
              <Stat value={stat.value} label={stat.label} format={stat.format} bad={stat.bad} />
            </Fragment>
          ))}
        </div>
        <div className="actions">
          <button className="btn" onClick={() => setLive((l) => !l)} title={live ? 'Pause live updates' : 'Resume live updates'} aria-label={live ? 'Pause live updates' : 'Resume live updates'}>
            <Icon name={live ? 'pause' : 'play'} size={13} />
            {live ? 'Pause' : 'Resume'}
          </button>
          <ExportMenu query={query} />
          <button className="btn" onClick={() => void clearRecordings()} title={filters.name ? `Delete all recordings of ${filters.name}` : 'Delete every recording'}>
            <Icon name="trash" size={13} />
            Clear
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
          hub={overview?.hub ?? null}
          onPickServer={pickServer}
          onPickSession={pickSession}
        />

        <main className="main">
          <div className="toolbar">
            <Select
              ariaLabel="Method"
              value={filters.method}
              onChange={(method) => patch({ method })}
              options={[
                { value: 'tools/call', label: 'Tool calls' },
                { value: 'all', label: 'All messages' },
              ]}
            />
            <Select
              ariaLabel="Status"
              value={filters.status}
              onChange={(status) => patch({ status })}
              options={[
                { value: 'all', label: 'Any status' },
                { value: 'ok', label: 'Succeeded', tone: 'ok' },
                { value: 'error', label: 'Failed', tone: 'err' },
                { value: 'pending', label: 'In flight', tone: 'info' },
              ]}
            />
            <label className="search">
              <Icon name="search" size={14} />
              <input
                type="search"
                placeholder="Search tool, args, error…"
                value={filters.q}
                onChange={(e) => patch({ q: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    patch({ q: '' });
                  }
                }}
                spellCheck={false}
                aria-label="Search calls"
              />
              <kbd className="kbd">/</kbd>
            </label>
            <label className="toggle" title="Include replays">
              <input type="checkbox" checked={filters.origin === 'all'} onChange={(e) => patch({ origin: e.target.checked ? 'all' : 'live' })} />
              <span className="track">
                <span className="knob" />
              </span>
              Replays
            </label>
            {filters.sessionId && (
              <button className="chip" onClick={() => pickSession(null)} title="Stop filtering by session">
                session {filters.sessionId.slice(-8)}
                <Icon name="x" size={11} />
              </button>
            )}
            <span className="spacer" />
            <div className="seg" role="tablist" aria-label="View">
              <button role="tab" aria-selected={view === 'list'} className={view === 'list' ? 'active' : ''} onClick={() => setView('list')}>
                <Icon name="list" size={14} />
                List
              </button>
              <button role="tab" aria-selected={view === 'waterfall'} className={view === 'waterfall' ? 'active' : ''} onClick={() => setView('waterfall')}>
                <Icon name="activity" size={14} />
                Waterfall
              </button>
            </div>
          </div>

          <div className="content" tabIndex={0} onKeyDown={onListKey}>
            {showOnboarding ? (
              <Onboarding />
            ) : view === 'waterfall' ? (
              <Waterfall items={items} selectedId={selectedId} onSelect={select} now={now} />
            ) : (
              <div className="list" role="listbox" aria-label="Recorded calls" ref={listRef}>
                <div className="row head" aria-hidden>
                  <span className="cell">time</span>
                  <span className="cell" />
                  <span className="cell">tool · method / preview</span>
                  <span className="cell">status</span>
                  <span className="cell ms">duration</span>
                  <span className="cell">session</span>
                </div>
                <div className="sel" aria-hidden ref={selRef} />
                {items.map((item) => (
                  <button
                    key={item.id}
                    role="option"
                    aria-selected={item.id === selectedId}
                    className="row"
                    data-selected={item.id === selectedId}
                    data-status={item.status}
                    data-id={item.id}
                    onClick={() => select(item.id)}
                    title={`${item.tool ?? item.method}\n${item.preview ?? ''}${item.resultPreview ? `\n→ ${item.resultPreview}` : ''}`}
                  >
                    <span className="cell time">{formatClock(item.ts)}</span>
                    <span className="cell bar" aria-hidden>
                      <i className={`fill st-${item.status}`} style={{ width: `${durationPct(item.durationMs, maxMs)}%` }} />
                    </span>
                    <span className="cell main">
                      <span className="line1">
                        <span className="dir" title={item.direction === 'c2s' ? 'client → server' : 'server → client'}>
                          <Icon name={item.direction === 'c2s' ? 'arrow-right' : 'arrow-left'} size={12} />
                        </span>
                        <span className="tool">{item.tool ?? item.method}</span>
                        {item.tool && <span className="method">{item.method}</span>}
                        {item.origin === 'replay' && <span className="tag">replay</span>}
                      </span>
                      <span className={`line2${item.error ? ' bad' : ''}`}>{item.error ?? item.preview ?? ''}</span>
                    </span>
                    <span className="cell status">
                      <StatusPill status={item.status} />
                    </span>
                    <span className="cell ms">{formatDuration(item.durationMs)}</span>
                    <span className="cell server">{clients.get(item.sessionId) ?? item.sessionName}</span>
                  </button>
                ))}
                {!loading && items.length === 0 && <div className="empty small pad">No calls match these filters.</div>}
                {next && (
                  <button className="load-more" onClick={() => void loadMore()}>
                    Load older calls
                  </button>
                )}
              </div>
            )}
          </div>

          <footer className="list-foot">
            <span>
              {loading ? 'loading…' : `${items.length}${next ? '+' : ''} calls`} · {failedShown} failed · updated{' '}
              {loadedAt === null ? '—' : timeAgo(loadedAt, now)}
            </span>
            <span className="spacer" />
            <Hint keys="↑ ↓">navigate</Hint>
            <Hint keys="/">search</Hint>
            <Hint keys="esc">close</Hint>
          </footer>
        </main>

        {detail && <Detail ref={detailRef} detail={detail} latency={latency} onClose={leave} onOpen={select} />}
      </div>
    </div>
  );
}
