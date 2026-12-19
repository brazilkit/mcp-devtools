import type { ReactNode } from 'react';
import type { EventKind, EventLevel, ExchangeStatus, SessionMode } from './api.ts';

const STATUS_LABEL: Record<ExchangeStatus, string> = {
  success: 'ok',
  isError: 'tool error',
  error: 'error',
  aborted: 'aborted',
  pending: 'in flight',
};

export function StatusPill({ status }: { status: ExchangeStatus }) {
  return <span className={`pill pill-${status}`}>{STATUS_LABEL[status]}</span>;
}

const MODE_GLYPH: Record<SessionMode, string> = { stdio: '⌁', http: '⇄', replay: '↺', mock: '▣' };

export function ModeIcon({ mode }: { mode: SessionMode }) {
  return (
    <span className="mode" title={mode === 'http' ? 'Streamable HTTP' : mode}>
      {MODE_GLYPH[mode] ?? '·'}
    </span>
  );
}

const KIND_LABEL: Record<EventKind, string> = {
  stderr: 'stderr',
  notification: 'notification',
  raw: 'non-JSON',
  lifecycle: 'lifecycle',
  transport: 'transport',
  orphan: 'orphan',
};

export function KindBadge({ kind }: { kind: EventKind }) {
  return <span className={`kind kind-${kind}`}>{KIND_LABEL[kind] ?? kind}</span>;
}

export function levelOf(level: EventLevel | null, kind: EventKind): EventLevel {
  if (level) {
    return level;
  }
  return kind === 'raw' || kind === 'orphan' ? 'error' : 'info';
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children}
    </div>
  );
}
