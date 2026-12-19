export { formatBytes, formatClock, formatDuration } from '../../src/util/format.ts';

/** Compact wall-clock time for axis labels. */
export function shortClock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function timeAgo(ts: number | null, now: number = Date.now()): string {
  if (ts === null) {
    return 'never';
  }
  const diff = Math.max(0, now - ts);
  if (diff < 5_000) {
    return 'just now';
  }
  if (diff < 60_000) {
    return `${Math.floor(diff / 1000)}s ago`;
  }
  if (diff < 3_600_000) {
    return `${Math.floor(diff / 60_000)}m ago`;
  }
  if (diff < 86_400_000) {
    return `${Math.floor(diff / 3_600_000)}h ago`;
  }
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function dateTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

/** Calendar date only; pair it with `formatClock` for a full timestamp. */
export function dateOnly(ts: number): string {
  return new Date(ts).toLocaleDateString();
}

/** Width of a duration bar on a log scale, as a percentage of the slowest call. */
export function durationPct(ms: number | null, maxMs: number | null): number {
  if (ms === null || maxMs === null || maxMs <= 0) {
    return 0;
  }
  const pct = (100 * Math.log10(1 + ms)) / Math.log10(1 + maxMs);
  return Math.min(100, Math.max(1.5, pct));
}

export function percent(part: number, total: number): string {
  if (total === 0) {
    return '0%';
  }
  const p = (100 * part) / total;
  return `${p < 1 ? p.toFixed(1) : Math.round(p)}%`;
}

export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const keep = Math.max(1, max - 1);
  return `${text.slice(0, keep)}…`;
}
