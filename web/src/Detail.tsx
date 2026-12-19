import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { animate, stagger, type Tickable } from 'animejs';
import { api, ApiError, type EventRow, type ExchangeDetailResponse, type ExchangeRow, type LatencyStat, type ReplayResponse } from './api.ts';
import { KindBadge, StatusPill, levelOf } from './bits.tsx';
import { dateOnly, dateTime, formatBytes, formatClock, formatDuration } from './format.ts';
import { DiffView, prettyJson } from './JsonTree.tsx';
import { Icon, LogoMark } from './icons.tsx';
import { MOTION, handOff, reducedMotion, reveal, useMotion, within } from './motion.ts';
import { parseBody, RawView, RequestView, requestParams, ResponseView } from './Payload.tsx';

type Tab = 'result' | 'request' | 'raw' | 'logs' | 'replay';

/** Where a duration sits on the log scale every bar in the panel is drawn on: 0 for the fastest call, 100 for the slowest. */
function onScale(ms: number, maxMs: number): number {
  return maxMs > 0 ? Math.min(100, (100 * Math.log10(1 + ms)) / Math.log10(1 + maxMs)) : 100;
}

function msText(ms: number | null): string {
  return ms === null ? '—' : `${ms.toFixed(ms < 100 ? 1 : 0)} ms`;
}

export function Detail({
  ref,
  detail,
  latency,
  onClose,
  onOpen,
}: {
  ref?: RefObject<HTMLElement | null>;
  detail: ExchangeDetailResponse;
  /** Latency of the current filter, for the ruler under the route. */
  latency: LatencyStat | null;
  onClose: () => void;
  /** Open another exchange in this pane. */
  onOpen: (id: string) => void;
}) {
  const { exchange, session } = detail;
  const canReplay = exchange.direction === 'c2s';
  const [tab, setTab] = useState<Tab>('result');

  useEffect(() => {
    if (tab === 'replay' && !canReplay) {
      setTab('result');
    }
  }, [canReplay, tab]);

  const copyText = useMemo(() => {
    const request = parseBody(exchange.request);
    const response = parseBody(exchange.response);
    return prettyJson({
      id: exchange.id,
      session: { id: session.id, name: session.name, client: session.client, server: session.server, protocolVersion: session.protocolVersion },
      direction: exchange.direction,
      method: exchange.method,
      ts: new Date(exchange.ts).toISOString(),
      durationMs: exchange.durationMs,
      status: exchange.status,
      request: request?.ok ? request.json : exchange.request,
      response: response?.ok ? response.json : exchange.response,
    });
  }, [exchange, session]);

  const tabs: Array<{ id: Tab; label: string; when?: boolean }> = [
    { id: 'result', label: 'Result' },
    { id: 'request', label: 'Request' },
    { id: 'raw', label: 'Raw' },
    { id: 'logs', label: `Logs${detail.events.length ? ` (${detail.events.length})` : ''}` },
    { id: 'replay', label: 'Replay', when: canReplay },
  ];

  // The pane slides in the first time it opens; for every other call only its content changes.
  const arrived = useRef(false);
  useMotion(
    ref ?? null,
    (scope) => {
      const first = !arrived.current;
      arrived.current = true;
      if (reducedMotion()) {
        return;
      }
      if (first) {
        reveal(animate(scope.root, { x: [28, 0], opacity: [0, 1], duration: MOTION.inspectorEnter.duration, ease: MOTION.inspectorEnter.ease }));
      }
      reveal(
        animate(within(scope, '.detail-head > *, .tabs, .detail-body'), {
          y: [first ? 8 : 4, 0],
          opacity: [0, 1],
          delay: stagger(MOTION.inspectorEnter.stagger, { start: first ? 80 : 0 }),
          duration: 420,
          ease: 'out(3)',
        }),
      );
    },
    [detail.exchange.id],
  );

  // The dashes travel only while the request is on the wire.
  const routeRef = useRef<HTMLDivElement>(null);
  const pending = exchange.status === 'pending';
  useMotion(
    routeRef,
    (scope) => {
      if (!pending || reducedMotion()) {
        return;
      }
      animate(within(scope, '.wire line'), { strokeDashoffset: [0, -10], duration: MOTION.wireFlow.duration, ease: MOTION.wireFlow.ease, loop: true });
    },
    [pending],
  );

  // One indicator travels under the tabs instead of each tab carrying its own underline.
  const tabsRef = useRef<HTMLElement>(null);
  const indRef = useRef<HTMLSpanElement>(null);
  const indicator = useRef<Tickable | null>(null);
  // The indicator is seated under the first tab of each call; only a tab click makes it travel.
  const seatedFor = useRef<string | null>(null);
  useEffect(() => {
    const nav = tabsRef.current;
    const el = indRef.current;
    const active = nav?.querySelector<HTMLElement>('.tab[aria-selected="true"]') ?? null;
    if (!nav || !el || !active) {
      return;
    }
    const x = active.offsetLeft;
    const width = active.offsetWidth;
    if (seatedFor.current !== detail.exchange.id || reducedMotion()) {
      seatedFor.current = detail.exchange.id;
      handOff(indicator.current);
      indicator.current = null;
      el.style.transform = `translateX(${x}px)`;
      el.style.width = `${width}px`;
      return;
    }
    indicator.current = animate(el, { x, width, ease: MOTION.tabSlide });
  }, [tab, detail.exchange.id]);

  // The latency marker seeks to the call's place between p50 and the slowest call.
  const markerRef = useRef<HTMLElement>(null);
  const rangeRef = useRef<HTMLElement>(null);
  const place = useRef({ p: 0 });
  const seek = useRef<Tickable | null>(null);
  const maxMs = latency?.max ?? null;
  useEffect(() => {
    const marker = markerRef.current;
    const range = rangeRef.current;
    if (!marker || !range || exchange.durationMs === null || maxMs === null) {
      return;
    }
    const target = onScale(exchange.durationMs, maxMs);
    const draw = (): void => {
      marker.style.left = `${place.current.p}%`;
      range.style.width = `${place.current.p}%`;
    };
    handOff(seek.current);
    if (reducedMotion()) {
      seek.current = null;
      place.current.p = target;
      draw();
      return;
    }
    seek.current = reveal(
      animate(place.current, { p: target, ease: MOTION.rulerSeek, onUpdate: draw }),
      () => {
        place.current.p = target;
        draw();
      },
    );
  }, [exchange.durationMs, maxMs]);

  // Tab content settles in; the pane around it stays where it is.
  const panelRef = useRef<HTMLDivElement>(null);
  useMotion(
    panelRef,
    (scope) => {
      if (!reducedMotion()) {
        reveal(animate(scope.root, { y: [6, 0], opacity: [0, 1], duration: 260, ease: 'out(3)' }));
      }
    },
    [tab],
  );

  return (
    <aside className="detail" aria-label="Call detail" ref={ref}>
      <header className="detail-head">
        <div className="detail-title">
          <StatusPill status={exchange.status} />
          <span className="tool">{exchange.tool ?? exchange.method}</span>
          {exchange.tool && <span className="method">{exchange.method}</span>}
          {exchange.origin === 'replay' && <span className="tag">replay</span>}
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="route" ref={routeRef} aria-label={`From ${session.client ?? 'the client'} through the proxy to ${session.server ?? session.name}`}>
          <span className="chip-node">
            <Icon name="monitor" size={12} />
            {session.client ?? 'unknown client'}
          </span>
          <svg className="wire" aria-hidden="true">
            <line x1="0" y1="1" x2="100%" y2="1" />
          </svg>
          <LogoMark size={16} className="tap" />
          <svg className="wire" aria-hidden="true">
            <line x1="0" y1="1" x2="100%" y2="1" />
          </svg>
          <Icon name="arrow-right" size={12} className="flow" />
          <span className="chip-node">
            <Icon name="server" size={12} />
            {session.server ?? session.name}
          </span>
        </div>
        {latency && latency.max ? (
          <div className="latency">
            <div className="latency-head">
              <span className="latency-label">latency</span>
              <span className="latency-value">{msText(exchange.durationMs)}</span>
            </div>
            <div className="ruler" aria-hidden="true">
              <i className="rail-line" />
              <i className="range" ref={rangeRef} />
              <i className="p50" style={{ left: `${onScale(latency.p50 ?? 1, latency.max)}%` }} />
              <i className="marker" ref={markerRef} />
            </div>
            <div className="scale">
              <span>p50 {formatDuration(latency.p50)}</span>
              <span>p95 {formatDuration(latency.p95)}</span>
            </div>
          </div>
        ) : null}
        <dl className="meta">
          <div>
            <dt>when</dt>
            <dd title={dateTime(exchange.ts)}>
              {formatClock(exchange.ts)} <span className="muted">{dateOnly(exchange.ts)}</span>
            </dd>
          </div>
          <div>
            <dt>size</dt>
            <dd>
              ↑ {formatBytes(exchange.requestBytes)} <span className="muted">↓ {formatBytes(exchange.responseBytes)}</span>
            </dd>
          </div>
          <div>
            <dt>session</dt>
            <dd title={session.id}>
              {session.id.slice(-12)} <span className="muted">· {session.mode}</span>
            </dd>
          </div>
        </dl>
      </header>
      <nav className="tabs" role="tablist" ref={tabsRef}>
        {tabs
          .filter((t) => t.when !== false)
          .map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className="tab" onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        <span className="tab-ind" aria-hidden="true" ref={indRef} />
      </nav>
      <div className="detail-body">
        <div role="tabpanel" ref={panelRef}>
          {tab === 'result' && (
            <>
              <ResponseView exchange={exchange} />
              <NearbyEvents detail={detail} onOpenLogs={() => setTab('logs')} />
            </>
          )}
          {tab === 'request' && <RequestView exchange={exchange} toolSchema={detail.toolSchema} />}
          {tab === 'raw' && <RawView exchange={exchange} />}
          {tab === 'logs' && <LogsPanel detail={detail} />}
          {tab === 'replay' && canReplay && <ReplayPanel detail={detail} onOpen={onOpen} />}
        </div>
        <div className="call-actions">
          {canReplay && tab !== 'replay' && (
            <button className="btn primary" onClick={() => setTab('replay')}>
              <Icon name="rotate-ccw" size={14} />
              Replay call
            </button>
          )}
          <CopyJsonButton text={copyText} />
          <a className="btn" href={`/api/export?format=markdown&id=${encodeURIComponent(exchange.id)}`} download>
            <Icon name="file-down" size={13} />
            Export .md
          </a>
          {exchange.replayOf && (
            <button className="btn" onClick={() => onOpen(exchange.replayOf!)} title="Show the exchange this one replays">
              original ↑
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

function CopyJsonButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          // Clipboard access may be denied; nothing to do.
        }
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={13} />
      {done ? 'Copied' : 'Copy JSON'}
    </button>
  );
}

/** A peek at the Logs tab: the three events closest in time to this call, oldest first. */
function NearbyEvents({ detail, onOpenLogs }: { detail: ExchangeDetailResponse; onOpenLogs: () => void }) {
  const { events, exchange } = detail;
  if (events.length === 0) {
    return null;
  }
  const nearest = [...events]
    .sort((a, b) => Math.abs(a.ts - exchange.ts) - Math.abs(b.ts - exchange.ts))
    .slice(0, 3)
    .sort((a, b) => a.ts - b.ts);
  const end = exchange.ts + (exchange.durationMs ?? 0);
  return (
    <section className="events" aria-label="Events near this call">
      <div className="events-head">
        <span className="card-title">nearby events</span>
        <button className="events-link" onClick={onOpenLogs}>
          Logs ({events.length})
          <Icon name="arrow-right" size={11} />
        </button>
      </div>
      {nearest.map((event) => (
        <div
          key={event.id}
          className={`event${exchange.durationMs !== null && event.ts >= exchange.ts && event.ts <= end ? ' current' : ''}`}
          title={singleLine(event.data, 400)}
        >
          <span>{formatClock(event.ts)}</span>
          <span>{event.direction === 'c2s' ? '→' : event.direction === 's2c' ? '←' : ''}</span>
          <KindBadge kind={event.kind} />
          <span className="data">{event.method ?? singleLine(event.data, 80)}</span>
        </div>
      ))}
    </section>
  );
}

function LogsPanel({ detail }: { detail: ExchangeDetailResponse }) {
  const { events } = detail;
  const [older, setOlder] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState<{ ts: number; id: string } | null>(null);
  const [exhausted, setExhausted] = useState(false);

  // The API pages newest-first; the pane reads oldest-first.
  const first = events[0];
  const loadMore = async (): Promise<void> => {
    if (!first || loading) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const page = await api.events(detail.session.id, next ?? { ts: first.ts, id: first.id });
      setOlder((list) => [...page.items.slice().reverse(), ...list]);
      setNext(page.next);
      setExhausted(page.next === null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const all = useMemo(() => [...older, ...events], [older, events]);
  return (
    <div className="logs">
      <p className="help">Notifications, server logs and transport events around this call, oldest first.</p>
      {all.length === 0 && <div className="empty small">Nothing was logged around this call.</div>}
      {all.map((event) => (
        <div key={event.id} className={`log-row level-${levelOf(event.level, event.kind)}${event.method ? '' : ' no-method'}`}>
          <span className="log-time">{formatClock(event.ts)}</span>
          <KindBadge kind={event.kind} />
          {event.direction && <span className="dir muted">{event.direction === 'c2s' ? '→' : '←'}</span>}
          {event.method && <span className="log-method">{event.method}</span>}
          <span className="log-data">{singleLine(event.data, 400)}</span>
        </div>
      ))}
      {!exhausted && (
        <button className="btn" onClick={() => void loadMore()} disabled={loading}>
          {loading ? 'Loading…' : 'Load earlier logs'}
        </button>
      )}
      {error && <div className="callout error">{error}</div>}
    </div>
  );
}

function singleLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function ReplayPanel({ detail, onOpen }: { detail: ExchangeDetailResponse; onOpen: (id: string) => void }) {
  const { exchange, toolSchema } = detail;
  const [text, setText] = useState(() => prettyJson(requestParams(exchange)));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; replay: ExchangeRow | null } | null>(null);
  const [result, setResult] = useState<ReplayResponse | null>(null);

  const params = useMemo(() => parseBody(text), [text]);
  const valid = params?.ok === true;

  const run = async (): Promise<void> => {
    if (!valid || busy) {
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      setResult(await api.replay({ exchangeId: exchange.id, params: (params as { json: unknown }).json }));
    } catch (err) {
      const replay = err instanceof ApiError && err.body && typeof err.body === 'object' && 'replay' in err.body ? (err.body.replay as ExchangeRow) : null;
      setFailure({ message: err instanceof Error ? err.message : String(err), replay });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="replay">
      <p className="help">
        Sends this <code>{exchange.method}</code> request to the real server again, in a fresh session with the same handshake,
        and records the answer as a replay that you can compare with the original.
      </p>
      <label className="field-label" htmlFor="replay-params">
        Params to send{toolSchema ? ' · the input schema is in the Request tab' : ''}
      </label>
      <textarea
        id="replay-params"
        className="editor"
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={Math.min(18, Math.max(4, text.split('\n').length + 1))}
      />
      {!valid && <div className="callout error">This is not valid JSON.</div>}
      <div className="actions">
        <button className="btn primary" disabled={!valid || busy} onClick={() => void run()}>
          <Icon name="rotate-ccw" size={14} />
          {busy ? 'Replaying…' : 'Replay'}
        </button>
      </div>
      {failure && (
        <div className="callout error">
          <strong>Replay failed:</strong> {failure.message}
          {failure.replay && (
            <button className="btn" onClick={() => onOpen(failure.replay!.id)}>
              open the attempt
            </button>
          )}
        </div>
      )}
      {result && <Compare result={result} onOpen={onOpen} />}
    </div>
  );
}

function Compare({ result, onOpen }: { result: ReplayResponse; onOpen: (id: string) => void }) {
  const { original, replay } = result;
  // Compare the payload, not the JSON-RPC envelope: the response id always differs.
  const payload = (exchange: ExchangeRow): string => {
    const parsed = parseBody(exchange.response);
    if (!parsed?.ok) {
      return exchange.response ?? '';
    }
    if (isRecord(parsed.json) && ('result' in parsed.json || 'error' in parsed.json)) {
      return prettyJson(parsed.json.result ?? parsed.json.error);
    }
    return prettyJson(parsed.json);
  };
  const delta = (replay.durationMs ?? 0) - (original.durationMs ?? 0);
  return (
    <div className="compare">
      <div className="compare-head">
        <div className="compare-side">
          <span>Original</span> <StatusPill status={original.status} /> <span className="ms">{formatDuration(original.durationMs)}</span>
        </div>
        <div className="compare-side">
          <span>Replay</span> <StatusPill status={replay.status} /> <span className="ms">{formatDuration(replay.durationMs)}</span>{' '}
          <span className={`delta ${delta <= 0 ? 'good' : 'bad'}`}>
            ({delta <= 0 ? '−' : '+'}
            {Math.abs(delta).toFixed(0)} ms)
          </span>
        </div>
      </div>
      {replay.error && <div className="callout error">{replay.error}</div>}
      <DiffView a={payload(original)} b={payload(replay)} />
      <button className="link" onClick={() => onOpen(replay.id)}>
        Open the replay in the timeline →
      </button>
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
