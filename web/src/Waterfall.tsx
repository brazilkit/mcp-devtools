import type { ExchangeStatus, ExchangeSummary } from './api.ts';
import { formatClock, formatDuration, shortClock } from './format.ts';
import { useElementWidth } from './hooks.ts';

const MAX_LANES = 30;
const LANE_HEIGHT = 20;
const AXIS_HEIGHT = 18;

const STATUS_LABEL: Record<ExchangeStatus, string> = {
  success: 'ok',
  isError: 'tool error',
  error: 'error',
  aborted: 'aborted',
  pending: 'in flight',
};

const STEPS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000, 6 * 3_600_000, 86_400_000];

function chooseTicks(start: number, end: number, target: number): number[] {
  const span = Math.max(end - start, 1);
  const step = STEPS.find((s) => span / s <= target) ?? STEPS[STEPS.length - 1]!;
  const ticks: number[] = [];
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
    ticks.push(t);
  }
  return ticks;
}

/** Every call as a bar on a shared time axis, stacked into lanes so bars don't overlap. */
export function Waterfall({
  items,
  selectedId,
  onSelect,
}: {
  items: ExchangeSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [setRef, width] = useElementWidth<HTMLDivElement>();
  if (items.length === 0) {
    return <div className="empty small pad">Nothing to draw for these filters.</div>;
  }
  const sorted = [...items].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  const start = sorted[0]!.ts;
  let end = start;
  for (const item of sorted) {
    end = Math.max(end, item.ts + (item.durationMs ?? 0));
  }
  const span = Math.max(end - start, 1);
  // Back-to-back calls would fuse into one bar; inset each by a pixel.
  const pad = width > 0 ? 100 / width : 0;

  const laneEnd: number[] = [];
  const placed = sorted.map((item) => {
    const until = item.ts + (item.durationMs ?? 0);
    let lane = laneEnd.findIndex((free) => free <= item.ts);
    if (lane === -1) {
      lane = laneEnd.length < MAX_LANES ? laneEnd.length : MAX_LANES - 1;
    }
    laneEnd[lane] = Math.max(laneEnd[lane] ?? Number.NEGATIVE_INFINITY, until);
    return { item, lane };
  });
  const lanes = Math.max(1, Math.min(laneEnd.length, MAX_LANES));
  const ticks = chooseTicks(start, end, Math.max(2, Math.floor(width / 150)));

  return (
    <div className="wf" ref={setRef} style={{ height: AXIS_HEIGHT + lanes * LANE_HEIGHT }}>
      {ticks.map((tick) => (
        <div key={tick} className="wf-tick" style={{ left: `${((tick - start) / span) * 100}%` }}>
          <span>{shortClock(tick)}</span>
        </div>
      ))}
      {placed.map(({ item, lane }) => {
        const left = ((item.ts - start) / span) * 100;
        const barWidth = Math.max(((item.durationMs ?? 0) / span) * 100 - 2 * pad, pad);
        return (
          <button
            key={item.id}
            className={`wf-bar st-${item.status}${item.origin === 'replay' ? ' replay' : ''}`}
            style={{ left: `${left + pad}%`, width: `${barWidth}%`, top: AXIS_HEIGHT + lane * LANE_HEIGHT }}
            data-selected={item.id === selectedId}
            title={`${formatClock(item.ts)} · ${item.tool ?? item.method} · ${STATUS_LABEL[item.status]} · ${formatDuration(item.durationMs)}`}
            onClick={() => onSelect(item.id)}
            aria-label={`${item.tool ?? item.method} at ${formatClock(item.ts)}`}
          />
        );
      })}
    </div>
  );
}
