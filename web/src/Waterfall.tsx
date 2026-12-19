import { useEffect, useMemo, useRef } from 'react';
import { animate, stagger } from 'animejs';
import type { ExchangeStatus, ExchangeSummary } from './api.ts';
import { formatClock, formatDuration, shortClock } from './format.ts';
import { useElementWidth } from './hooks.ts';
import { MOTION, reducedMotion, reveal, useMotion, within } from './motion.ts';

const LANE_HEIGHT = 32;
/** Width of the tool-name column on the left; keep in step with --wf-label in styles.css. */
const LABEL_WIDTH = 132;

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

/** Log-spaced duration buckets, on the same scale as the row bars and the latency ruler. */
const BUCKETS: ReadonlyArray<readonly [string, number]> = [
  ['<3 ms', 3.2],
  ['3–16 ms', 16],
  ['16–80 ms', 80],
  ['80–400 ms', 400],
  ['0.4–2 s', 2000],
  ['>2 s', Infinity],
];

/** Every call as a labelled lane on a shared time axis. */
export function Waterfall({
  items,
  selectedId,
  onSelect,
  now,
}: {
  items: ExchangeSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Wall-clock time the chart runs to while a call is in flight. */
  now: number;
}) {
  const [el, setEl, width] = useElementWidth<HTMLDivElement>();
  const grown = useRef(new WeakSet<Element>());

  const sorted = useMemo(() => [...items].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id)), [items]);

  // Bars that just arrived grow out of their start time; the others keep their length.
  useEffect(() => {
    if (el === null) {
      return;
    }
    const fresh = Array.from(el.querySelectorAll<HTMLElement>('.wf-bar')).filter((bar) => !grown.current.has(bar));
    for (const bar of fresh) {
      grown.current.add(bar);
    }
    if (fresh.length === 0 || reducedMotion()) {
      return;
    }
    reveal(
      animate(fresh, {
        scaleX: [0, 1],
        delay: stagger(MOTION.barGrow.stagger, { start: fresh.length > 1 ? 60 : 0 }),
        duration: MOTION.barGrow.duration,
        ease: MOTION.barGrow.ease,
      }),
    );
  }, [el, items]);

  // The frame of the chart (axis, grid, names) and the distribution arrive once.
  useMotion(
    el,
    (scope) => {
      if (reducedMotion()) {
        return;
      }
      reveal(animate(within(scope, '.wf-axis, .wf-grid, .wf-label'), { opacity: [0, 1], duration: 400, ease: 'out(2)' }));
      reveal(
        animate(within(scope, '.dist-bar'), { scaleY: [0, 1], delay: stagger(30, { start: 200 }), duration: MOTION.barGrow.duration, ease: MOTION.barGrow.ease }),
      );
    },
    [],
  );

  if (sorted.length === 0) {
    return <div className="empty small pad">Nothing to draw for these filters.</div>;
  }

  const start = sorted[0]!.ts;
  let lastEnd = start;
  for (const item of sorted) {
    lastEnd = Math.max(lastEnd, item.ts + (item.durationMs ?? 0));
  }
  // An in-flight call stretches the axis to "now", but never past one more window of what has already finished.
  const windowMs = Math.max(lastEnd - start, 1000);
  const inFlight = sorted.some((item) => item.status === 'pending');
  const showNow = inFlight && now <= lastEnd + windowMs;
  const end = inFlight ? Math.max(lastEnd, Math.min(now, lastEnd + windowMs)) : lastEnd;
  const spanMs = Math.max(end - start, 1);
  const at = (ts: number): number => Math.min(100, ((ts - start) / spanMs) * 100);

  const track = Math.max(width - LABEL_WIDTH, 0);
  const ticks = chooseTicks(start, end, Math.max(2, Math.floor(track / 150)));
  const placed = sorted.map((item) => {
    const left = at(item.ts);
    const until = item.durationMs === null ? (inFlight ? end : item.ts + 1) : item.ts + item.durationMs;
    const span = Math.max(at(Math.max(until, item.ts + 1)) - left, 0.3);
    return { item, left, span, label: item.tool ?? item.method, showDur: item.durationMs !== null && (span / 100) * track >= 44 };
  });
  const selectedMs = sorted.find((item) => item.id === selectedId)?.durationMs ?? null;

  return (
    <div className="wf" ref={setEl}>
      <div className="wf-axis" aria-hidden="true">
        {ticks.map((tick) => (
          <span key={tick} className="wf-tick" style={{ left: `${at(tick)}%` }}>
            {shortClock(tick)}
          </span>
        ))}
        {showNow && <span className="wf-tick now">now</span>}
      </div>
      <div className="wf-body" style={{ height: placed.length * LANE_HEIGHT }}>
        <div className="wf-grid" aria-hidden="true">
          {ticks.map((tick) => (
            <i key={tick} className="wf-grid-line" style={{ left: `${at(tick)}%` }} />
          ))}
          {showNow && <i className="wf-now" />}
        </div>
        {placed.map(({ item, left, span, label, showDur }) => (
          <div key={item.id} className="wf-lane" data-selected={item.id === selectedId}>
            <span className="wf-label" title={item.sessionName}>
              {label}
            </span>
            <button
              className={`wf-bar st-${item.status}${item.origin === 'replay' ? ' replay' : ''}`}
              data-selected={item.id === selectedId}
              aria-pressed={item.id === selectedId}
              style={{ left: `${left}%`, width: `${span}%` }}
              title={`${formatClock(item.ts)} · ${item.tool ?? item.method} · ${STATUS_LABEL[item.status]} · ${formatDuration(item.durationMs)}`}
              onClick={() => onSelect(item.id)}
              aria-label={`${item.tool ?? item.method} at ${formatClock(item.ts)}`}
            />
            {showDur && (
              <span className="wf-dur" style={{ left: `calc(${left + span}% + 6px)` }} aria-hidden="true">
                {formatDuration(item.durationMs)}
              </span>
            )}
          </div>
        ))}
      </div>
      <Distribution items={sorted} selectedMs={selectedMs} />
    </div>
  );
}

/** How the completed calls spread over duration; the selected call's bucket is highlighted. */
function Distribution({ items, selectedMs }: { items: ExchangeSummary[]; selectedMs: number | null }) {
  const done = items.filter((item) => item.durationMs !== null);
  const inBucket = (ms: number, index: number): boolean => ms < BUCKETS[index]![1] && (index === 0 || ms >= BUCKETS[index - 1]![1]);
  const buckets = BUCKETS.map(([label], index) => ({
    label,
    count: done.filter((item) => inBucket(item.durationMs!, index)).length,
    selected: selectedMs !== null && inBucket(selectedMs, index),
  }));
  const max = Math.max(1, ...buckets.map((bucket) => bucket.count));
  return (
    <div className="dist" aria-label="Duration distribution">
      <div className="dist-head">
        <span className="dist-title">duration distribution</span>
        <span className="dist-note">{done.length} completed calls · log scale</span>
      </div>
      <div className="dist-chart">
        {buckets.map((bucket) => (
          <div key={bucket.label} className={`dist-col${bucket.selected ? ' sel' : ''}`} title={`${bucket.label}: ${bucket.count}`}>
            <span className="dist-count">{bucket.count}</span>
            <i className="dist-bar" style={{ height: `${bucket.count ? Math.max((bucket.count / max) * 70, 3) : 0}px` }} />
          </div>
        ))}
      </div>
      <div className="dist-labels">
        {buckets.map((bucket) => (
          <span key={bucket.label}>{bucket.label}</span>
        ))}
      </div>
    </div>
  );
}
