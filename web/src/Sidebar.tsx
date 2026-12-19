import type { ServerView, SessionView } from './api.ts';
import { ModeIcon } from './bits.tsx';
import { percent, timeAgo } from './format.ts';

export function Sidebar({
  servers,
  sessions,
  activeName,
  activeSession,
  showReplays,
  now,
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
  onPickServer: (name: string | null) => void;
  onPickSession: (session: SessionView | null) => void;
}) {
  const sorted = [...servers].sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0));
  const visibleSessions = sessions
    .filter((s) => !activeName || s.name === activeName)
    .filter((s) => showReplays || s.mode !== 'replay' || s.id === activeSession)
    .slice(0, 14);
  return (
    <nav className="sidebar" aria-label="Servers and sessions">
      <div className="side-section">
        <h3>Servers</h3>
        <button className="side-item" data-active={activeName === null} onClick={() => onPickServer(null)}>
          <span className="dot" />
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
            <span className={`dot ${server.live > 0 ? 'live' : ''}`} />
            <span className="side-name">{server.name}</span>
            {server.calls > 0 && <span className="side-count">{server.calls}</span>}
            {server.errors > 0 && (
              <span className="side-errors" title={`${percent(server.errors, server.calls)} of calls failed`}>
                {server.errors}
              </span>
            )}
            {!server.configured && (
              <span className="tag" title="Only in old recordings; not in the current config">
                old
              </span>
            )}
          </button>
        ))}
        {sorted.length === 0 && <div className="side-empty">No servers recorded yet.</div>}
      </div>
      <div className="side-section grow">
        <h3>Sessions</h3>
        {activeSession && (
          <button className="side-item" data-active={true} onClick={() => onPickSession(null)}>
            <span className="dot" />
            <span className="side-name">Clear session filter</span>
          </button>
        )}
        {visibleSessions.map((s) => (
          <button
            key={s.id}
            className="side-item"
            data-active={s.id === activeSession}
            onClick={() => onPickSession(s)}
            title={`${s.name} · ${s.mode} · client ${s.client ?? 'unknown'} · server ${s.server ?? 'unknown'}${s.endReason ? ` · ended: ${s.endReason}` : ''}`}
          >
            <ModeIcon mode={s.mode} />
            <span className="side-main">
              <span className="side-name">{s.client ?? s.name}</span>
              <span className="side-sub">
                {s.mode === 'replay'
                  ? `${s.name} · replay · ${timeAgo(s.startedAt, now)}`
                  : `${s.name} · ${timeAgo(s.startedAt, now)} · ${s.calls} calls`}
                {s.mode !== 'replay' && s.errors > 0 && <span className="bad"> · {s.errors} failed</span>}
              </span>
            </span>
            {s.live && <span className="live-tag">live</span>}
          </button>
        ))}
        {visibleSessions.length === 0 && <div className="side-empty">No sessions recorded yet.</div>}
      </div>
    </nav>
  );
}
