import { useEffect, useMemo, useState } from 'react';
import { api, ApiError, type EventRow, type ExchangeDetailResponse, type ExchangeRow, type ReplayResponse } from './api.ts';
import { KindBadge, StatusPill, levelOf } from './bits.tsx';
import { dateOnly, dateTime, formatBytes, formatClock, formatDuration } from './format.ts';
import { CopyButton, DiffView, prettyJson } from './JsonTree.tsx';
import { parseBody, RawView, RequestView, requestParams, ResponseView } from './Payload.tsx';

type Tab = 'result' | 'request' | 'raw' | 'logs' | 'replay';

export function Detail({
  detail,
  onClose,
  onOpen,
}: {
  detail: ExchangeDetailResponse;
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

  return (
    <aside className="detail" aria-label="Call detail">
      <header className="detail-head">
        <div className="detail-title">
          <StatusPill status={exchange.status} />
          <span className="tool">{exchange.tool ?? exchange.method}</span>
          {exchange.tool && <span className="method">{exchange.method}</span>}
          <span className="muted">{exchange.direction === 'c2s' ? 'client → server' : 'server → client'}</span>
          {exchange.origin === 'replay' && <span className="tag">replay</span>}
          <button className="icon-btn close" onClick={onClose} title="Close (Esc)" aria-label="Close">
            ✕
          </button>
        </div>
        <dl className="meta">
          <div>
            <dt>When</dt>
            <dd title={dateTime(exchange.ts)}>
              {formatClock(exchange.ts)} <span className="muted">· {dateOnly(exchange.ts)}</span>
            </dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{exchange.durationMs === null ? '—' : `${exchange.durationMs.toFixed(exchange.durationMs < 100 ? 1 : 0)} ms`}</dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>
              ↑ {formatBytes(exchange.requestBytes)} ↓ {formatBytes(exchange.responseBytes)}
            </dd>
          </div>
          <div>
            <dt>Server</dt>
            <dd>
              {session.name} <span className="muted">{session.server ?? ''}</span>
            </dd>
          </div>
          <div>
            <dt>Client</dt>
            <dd>{session.client ?? '—'}</dd>
          </div>
          <div>
            <dt>Session</dt>
            <dd title={session.id}>
              <code>{session.id.slice(-12)}</code> <span className="muted">· {session.mode}</span>
            </dd>
          </div>
        </dl>
        <div className="actions">
          <CopyButton label="copy JSON" text={copyText} />
          <a className="btn" href={`/api/export?format=markdown&id=${encodeURIComponent(exchange.id)}`} download>
            export .md
          </a>
          {exchange.replayOf && (
            <button className="btn" onClick={() => onOpen(exchange.replayOf!)} title="Show the exchange this one replays">
              original ↑
            </button>
          )}
        </div>
      </header>
      <nav className="tabs" role="tablist">
        {tabs
          .filter((t) => t.when !== false)
          .map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
      </nav>
      <div className="detail-body" role="tabpanel">
        {tab === 'result' && <ResponseView exchange={exchange} />}
        {tab === 'request' && <RequestView exchange={exchange} toolSchema={detail.toolSchema} />}
        {tab === 'raw' && <RawView exchange={exchange} />}
        {tab === 'logs' && <LogsPanel detail={detail} />}
        {tab === 'replay' && canReplay && <ReplayPanel detail={detail} onOpen={onOpen} />}
      </div>
    </aside>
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
        <div>
          <span className="muted">Original</span> <StatusPill status={original.status} /> <span>{formatDuration(original.durationMs)}</span>
        </div>
        <div>
          <span className="muted">Replay</span> <StatusPill status={replay.status} /> <span>{formatDuration(replay.durationMs)}</span>{' '}
          <span className={`muted ${delta <= 0 ? 'good' : 'bad'}`}>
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
