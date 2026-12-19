import { useState, type ReactNode } from 'react';
import { truncateMiddle } from './format.ts';

const MAX_STRING = 240;
const ARRAY_STEP = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collapsible JSON viewer: lazy, copyable, and tolerant of very large values. */
export function JsonTree({ value, name, defaultDepth = 2 }: { value: unknown; name?: string | null; defaultDepth?: number }) {
  return (
    <div className="jt">
      <Node name={name ?? null} value={value} depth={0} defaultDepth={defaultDepth} last />
    </div>
  );
}

function Node({ name, value, depth, defaultDepth, last }: { name: string | null; value: unknown; depth: number; defaultDepth: number; last: boolean }) {
  if (isRecord(value)) {
    const entries = Object.entries(value);
    return (
      <Collapsible
        name={name}
        depth={depth}
        openByDefault={depth < defaultDepth}
        summary={`${entries.length} ${entries.length === 1 ? 'key' : 'keys'}`}
        bracket="{"
      >
        {entries.map(([key, child], i) => (
          <Node key={key} name={key} value={child} depth={depth + 1} defaultDepth={defaultDepth} last={i === entries.length - 1} />
        ))}
      </Collapsible>
    );
  }
  if (Array.isArray(value)) {
    return (
      <Collapsible
        name={name}
        depth={depth}
        openByDefault={depth < defaultDepth && value.length <= ARRAY_STEP}
        summary={`${value.length} items`}
        bracket="["
      >
        <ArrayItems items={value} depth={depth + 1} defaultDepth={defaultDepth} />
      </Collapsible>
    );
  }
  return (
    <div className="jt-line" style={{ paddingLeft: depth * 14 }}>
      {name !== null && <span className="jt-key">{JSON.stringify(name)}: </span>}
      <Scalar value={value} />
      {!last && <span className="jt-punct">,</span>}
    </div>
  );
}

function ArrayItems({ items, depth, defaultDepth }: { items: unknown[]; depth: number; defaultDepth: number }) {
  const [shown, setShown] = useState(ARRAY_STEP);
  const visible = Math.min(shown, items.length);
  return (
    <>
      {items.slice(0, visible).map((item, i) => (
        <Node key={i} name={String(i)} value={item} depth={depth} defaultDepth={defaultDepth} last={i === items.length - 1} />
      ))}
      {visible < items.length && (
        <button className="jt-more" style={{ paddingLeft: depth * 14 }} onClick={() => setShown((n) => n + ARRAY_STEP)}>
          Show {Math.min(ARRAY_STEP, items.length - visible)} more ({items.length - visible} hidden)
        </button>
      )}
    </>
  );
}

function Collapsible({
  name,
  depth,
  openByDefault,
  summary,
  bracket,
  children,
}: {
  name: string | null;
  depth: number;
  openByDefault: boolean;
  summary: string;
  /** Opening bracket, which also decides the closing one. */
  bracket: '{' | '[';
  children: ReactNode;
}) {
  const [open, setOpen] = useState(openByDefault);
  const close = bracket === '{' ? '}' : ']';
  return (
    <div className="jt-node">
      <div className="jt-line jt-row" style={{ paddingLeft: depth * 14 }}>
        <button className="jt-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'}>
          {open ? '▾' : '▸'}
        </button>
        {name !== null && <span className="jt-key">{JSON.stringify(name)}: </span>}
        {open ? (
          <span className="jt-punct">{bracket}</span>
        ) : (
          <button className="jt-summary" onClick={() => setOpen(true)} title="Expand">
            <span className="jt-punct">{bracket}</span>
            <span className="jt-summary-text">{summary}</span>
            <span className="jt-punct">{close}</span>
          </button>
        )}
      </div>
      {open && (
        <>
          {children}
          <div className="jt-line" style={{ paddingLeft: depth * 14 }}>
            <span className="jt-toggle jt-toggle-ghost" />
            <span className="jt-punct">{close}</span>
          </div>
        </>
      )}
    </div>
  );
}

function Scalar({ value }: { value: unknown }) {
  const [expanded, setExpanded] = useState(false);
  if (value === null) {
    return <span className="jt-null">null</span>;
  }
  if (typeof value === 'string') {
    const long = value.length > MAX_STRING;
    const text = long && !expanded ? truncateMiddle(value, MAX_STRING) : value;
    return (
      <span className="jt-scalar">
        <span className="jt-str">"{text}"</span>
        {long && (
          <button className="jt-more" onClick={() => setExpanded((e) => !e)}>
            {expanded ? 'less' : `… ${value.length.toLocaleString()} chars`}
          </button>
        )}
        {value.length > 0 && <CopyButton text={value} />}
      </span>
    );
  }
  if (typeof value === 'number') {
    return <span className="jt-num">{String(value)}</span>;
  }
  return <span className="jt-bool">{String(value)}</span>;
}

export function CopyButton({ text, label = 'copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="copy"
      title="Copy to clipboard"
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
      {done ? 'copied' : label}
    </button>
  );
}

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };

/** Line diff (longest common subsequence). Falls back to "everything changed" for huge inputs. */
export function diffLines(a: string, b: string): DiffLine[] {
  const left = a.split('\n');
  const right = b.split('\n');
  if (left.length * right.length > 4_000_000) {
    return [
      ...left.map((text) => ({ type: 'del' as const, text })),
      ...right.map((text) => ({ type: 'add' as const, text })),
    ];
  }
  const n = left.length;
  const m = right.length;
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        left[i] === right[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      out.push({ type: 'same', text: left[i]! });
      i++;
      j++;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      out.push({ type: 'del', text: left[i]! });
      i++;
    } else {
      out.push({ type: 'add', text: right[j]! });
      j++;
    }
  }
  while (i < n) {
    out.push({ type: 'del', text: left[i++]! });
  }
  while (j < m) {
    out.push({ type: 'add', text: right[j++]! });
  }
  return groupChanges(out);
}

/** Put the removed lines before the added ones inside each changed hunk. */
function groupChanges(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.type === 'same') {
      out.push(lines[i]!);
      i++;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.type !== 'same') {
      (lines[i]!.type === 'del' ? removed : added).push(lines[i]!);
      i++;
    }
    out.push(...removed, ...added);
  }
  return out;
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

export function DiffView({ a, b }: { a: string; b: string }) {
  const lines = diffLines(a, b);
  const changed = lines.filter((l) => l.type !== 'same').length;
  return (
    <div className="diff">
      <div className="diff-summary">{changed === 0 ? 'Identical' : `${changed} changed line${changed === 1 ? '' : 's'}`}</div>
      <pre className="diff-body">
        {lines.map((line, idx) => (
          <div key={idx} className={`diff-line diff-${line.type}`}>
            <span className="diff-sign">{line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}</span>
            {line.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}
