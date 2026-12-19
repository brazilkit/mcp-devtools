import { useEffect, useRef } from 'react';
import { stagger } from 'animejs';
import type { OverviewResponse, ServerView, SessionView } from './api.ts';
import { ModeIcon } from './bits.tsx';
import { enter, reducedMotion } from './motion.ts';
import { percent, timeAgo } from './format.ts';

export function Sidebar({
  servers,
  sessions,
  activeName,
  activeSession,
  showReplays,
  now,
  hub,
  onPickServer,
  onPickSession,
}: {
  servers: ServerView[];
  sessions: SessionView[];
  activeName: string | null;
  activeSession: string | null;
  /** Replay sessions only matter when the timeline includes replays. */
  showReplays: boolean;
  now: number;
  /** Endpoint the panel is served from, for the foot of the rail. */
  hub: OverviewResponse['hub'] | null;
  onPickServer: (name: string | null) => void;
  onPickSession: (session: SessionView | null) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const entered = useRef(new WeakSet<Element>());

  const sorted = [...servers].sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0));
  const visibleSessions = sessions
    .filter((s) => !activeName || s.name === activeName)
    .filter((s) => showReplays || s.mode !== 'replay' || s.id === activeSession)
    .slice(0, 14);

  // Rail items slide in as they appear; ones that were already there stay put.
  useEffect(() => {
    const root = ref.current;
    if (root === null) {
      return;
    }
    const fresh = Array.from(root.querySelectorAll<HTMLElement>('.side-item')).filter((item) => !entered.current.has(item));
    for (const item of fresh) {
      entered.current.add(item);
    }
    if (fresh.length === 0 || reducedMotion()) {
      return;
    }
    enter(fresh, { axis: 'x', distance: 8, delay: stagger(18, { start: 80 }) });
  }, [servers, sessions]);

  return (
    <nav className="rail" aria-label="Servers and sessions" ref={ref}>
      <div className="side-section">
        <h3 className="side-label">Servers</h3>
        <button className="side-item" data-active={activeName === null} onClick={() => onPickServer(null)}>
          <i className="dot" aria-hidden />
          <span className="side-name">All servers</span>
        </button>
        {sorted.map((server) => (
          <button
            key={server.name}
            className="side-item"
            data-active={server.name === activeName}
            onClick={() => onPickServer(server.name)}
            title={`${server.name} · ${server.sessions} sessions · ${server.calls} calls · ${server.errors} failed · last seen ${timeAgo(server.lastTs, now)}`}
          >
            <i className={`dot${server.live > 0 ? ' live' : ''}`} aria-hidden />
            <span className="side-name">{server.name}</span>
            {server.calls > 0 && <span className="side-count">{server.calls}</span>}
            {server.errors > 0 && (
              <span className="side-errors" title={`${percent(server.errors, server.calls)} of calls failed`}>
                {server.errors}
              </span>
            )}
            {!server.configured && (
              <span className="tag old" title="Only in old recordings; not in the current config">
                old
              </span>
            )}
          </button>
        ))}
        {sorted.length === 0 && <div className="side-empty">No servers recorded yet.</div>}
      </div>
      <div className="side-section grow">
        <h3 className="side-label">Sessions</h3>
        {activeSession && (
          <button className="side-item" data-active={true} onClick={() => onPickSession(null)}>
            <i className="dot" aria-hidden />
            <span className="side-name">Clear session filter</span>
          </button>
        )}
        {visibleSessions.map((s) => (
          <button
            key={s.id}
            className="side-item session"
            data-active={s.id === activeSession}
            onClick={() => onPickSession(s)}
            title={`${s.name} · ${s.mode} · client ${s.client ?? 'unknown'} · server ${s.server ?? 'unknown'}${s.endReason ? ` · ended: ${s.endReason}` : ''}`}
          >
            <ModeIcon mode={s.mode} />
            <span className="side-main">
              <span className="side-name-line">
                <span className="side-name">{s.client ?? s.name}</span>
                {s.mode !== 'replay' && s.errors > 0 && <span className="side-failed">✕ {s.errors}</span>}
                {s.live && <i className="dot live" aria-hidden />}
              </span>
              <span className="side-sub">
                {s.mode === 'replay'
                  ? `${s.name} · replay · ${timeAgo(s.startedAt, now)}`
                  : `${s.name} · ${timeAgo(s.startedAt, now)} · ${s.calls} calls`}
              </span>
            </span>
          </button>
        ))}
        {visibleSessions.length === 0 && <div className="side-empty">Sessions appear once a client connects.</div>}
      </div>
      <span className="rail-spacer" />
      <div className="rail-foot">
        <i className={`dot${hub && hub.mode === 'hub' ? ' on' : ''}`} aria-hidden />
        <span>{hub ? `${hub.mode} · 127.0.0.1:${hub.port}` : 'hub · —'}</span>
      </div>
    </nav>
  );
}
