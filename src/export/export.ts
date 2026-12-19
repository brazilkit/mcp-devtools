import type { Cursor, ExchangeFilter, ExchangeRow, ExchangeStatus, SessionRow } from '../store/types.ts';
import type { Store } from '../store/store.ts';
import { formatClock, formatDuration, safeJsonParse, singleLine } from '../util/json.ts';
import { isRecord } from '../util/jsonrpc.ts';
import { version } from '../util/version.ts';
import { redactLooseText, redactValue } from './redact.ts';

export interface ExportOptions {
  format: 'json' | 'markdown';
  filter: Omit<ExchangeFilter, 'limit'>;
  redact: boolean;
  /** Bodies larger than this are replaced by a note. */
  maxBodyBytes: number;
  maxRows?: number;
}

export interface ExportResult {
  content: string;
  filename: string;
  contentType: string;
  rows: number;
  truncated: boolean;
}

interface Body {
  /** Parsed (and possibly redacted) JSON, or null when the stored text was not valid JSON. */
  value: unknown;
  text: string | null;
  omitted: boolean;
}

export const DEFAULT_EXPORT_MAX_BODY_BYTES = 20 * 1024;
export const DEFAULT_EXPORT_MAX_ROWS = 5000;

const STATUS_ICON: Record<ExchangeStatus, string> = {
  success: '✅',
  isError: '⚠️',
  error: '❌',
  aborted: '🛑',
  pending: '⏳',
};

function collect(store: Store, filter: Omit<ExchangeFilter, 'limit'>, maxRows: number): { rows: ExchangeRow[]; truncated: boolean } {
  const rows: ExchangeRow[] = [];
  let before: Cursor | undefined;
  let truncated = false;
  for (;;) {
    const page = store.queryExchanges({ ...filter, limit: 500, before });
    for (const item of page.items) {
      const full = store.getExchange(item.id);
      if (full) {
        rows.push(full);
      }
    }
    if (!page.next || rows.length >= maxRows) {
      truncated = Boolean(page.next) || rows.length > maxRows;
      break;
    }
    before = page.next;
  }
  rows.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  return { rows: rows.slice(0, maxRows), truncated };
}

function prepareBody(text: string | null, bytes: number, opts: ExportOptions): Body {
  if (text === null) {
    return { value: null, text: null, omitted: false };
  }
  if (bytes > opts.maxBodyBytes) {
    return { value: null, text: null, omitted: true };
  }
  const parsed = safeJsonParse(text);
  if (!parsed.ok) {
    // Truncated or malformed: fall back to pattern-based redaction on the raw text.
    return { value: null, text: opts.redact ? redactLooseText(text) : text, omitted: false };
  }
  const value = opts.redact ? redactValue(parsed.value) : parsed.value;
  return { value, text: JSON.stringify(value, null, 2), omitted: false };
}

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

function stamped(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function sessionPublic(s: SessionRow): Record<string, unknown> {
  // `upstream` is deliberately left out: it can hold env vars and auth headers.
  return {
    id: s.id,
    name: s.name,
    mode: s.mode,
    client: s.client,
    server: s.server,
    protocolVersion: s.protocolVersion,
    startedAt: iso(s.startedAt),
    endedAt: s.endedAt === null ? null : iso(s.endedAt),
    endReason: s.endReason,
    parentId: s.parentId,
  };
}

/**
 * Build an export. `onlyRows` restricts it to specific exchanges (the "export
 * this call" action); otherwise rows are collected from the filter.
 */
export function buildExport(
  store: Store,
  opts: ExportOptions,
  now: number = Date.now(),
  onlyRows?: ExchangeRow[],
): ExportResult {
  const maxRows = opts.maxRows ?? DEFAULT_EXPORT_MAX_ROWS;
  const { rows, truncated } = onlyRows ? { rows: onlyRows, truncated: false } : collect(store, opts.filter, maxRows);
  const sessions = new Map<string, SessionRow>();
  for (const row of rows) {
    if (!sessions.has(row.sessionId)) {
      const s = store.getSession(row.sessionId);
      if (s) {
        sessions.set(s.id, s);
      }
    }
  }
  const stamp = stamped(now);
  const result =
    opts.format === 'json'
      ? buildJson(rows, sessions, opts, now, truncated)
      : buildMarkdown(rows, sessions, opts, now, truncated);
  return {
    ...result,
    filename: `mcp-devtools-${stamp}.${opts.format === 'json' ? 'json' : 'md'}`,
    rows: rows.length,
    truncated,
  };
}

function buildJson(
  rows: ExchangeRow[],
  sessions: Map<string, SessionRow>,
  opts: ExportOptions,
  now: number,
  truncated: boolean,
): { content: string; contentType: string } {
  const out = {
    format: 'mcp-devtools/export',
    version: 1,
    exportedAt: iso(now),
    tool: `mcp-devtools ${version()}`,
    redacted: opts.redact,
    truncated,
    filter: opts.filter,
    sessions: [...sessions.values()].map(sessionPublic),
    exchanges: rows.map((r) => {
      const request = prepareBody(r.request, r.requestBytes, opts);
      const response = prepareBody(r.response, r.responseBytes ?? 0, opts);
      return {
        id: r.id,
        sessionId: r.sessionId,
        ts: iso(r.ts),
        durationMs: r.durationMs,
        direction: r.direction,
        method: r.method,
        tool: r.tool,
        status: r.status,
        error: r.error,
        origin: r.origin,
        replayOf: r.replayOf,
        request: request.omitted ? `[omitted: ${r.requestBytes} bytes]` : (request.value ?? request.text),
        response: response.omitted ? `[omitted: ${r.responseBytes} bytes]` : (response.value ?? response.text),
      };
    }),
  };
  return { content: JSON.stringify(out, null, 2), contentType: 'application/json; charset=utf-8' };
}

function cell(text: string): string {
  return singleLine(text, 120).replace(/\|/g, '\\|') || ' ';
}

function fence(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) {
    longest = Math.max(longest, m[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function buildMarkdown(
  rows: ExchangeRow[],
  sessions: Map<string, SessionRow>,
  opts: ExportOptions,
  now: number,
  truncated: boolean,
): { content: string; contentType: string } {
  const lines: string[] = [
    '# MCP DevTools export',
    '',
    `_Generated ${iso(now)} by mcp-devtools ${version()} · ${rows.length} calls · ${errorsOf(rows)} failed` +
      `${opts.redact ? ' · secrets redacted' : ''}${truncated ? ' · output truncated' : ''}_`,
    '',
  ];
  const bySession = new Map<string, ExchangeRow[]>();
  for (const row of rows) {
    const list = bySession.get(row.sessionId) ?? [];
    list.push(row);
    bySession.set(row.sessionId, list);
  }
  let n = 0;
  for (const [sessionId, list] of bySession) {
    const s = sessions.get(sessionId);
    const first = list[0]!;
    const last = list.at(-1)!;
    lines.push(`## ${s?.name ?? first.sessionName}`);
    if (s) {
      const span = `${formatClock(first.ts)} → ${formatClock(last.ts)} on ${new Date(first.ts).toISOString().slice(0, 10)}`;
      const meta = [
        `client: ${s.client ?? 'unknown'}`,
        `server: ${s.server ?? 'unknown'}`,
        `protocol: ${s.protocolVersion ?? 'unknown'}`,
        span,
      ];
      if (s.endReason) {
        meta.push(`ended: ${s.endReason}`);
      }
      lines.push(`_${meta.join(' · ')} · session \`${s.id}\`_`);
    }
    // Prepare bodies once: the table summarises the same (redacted) params shown below.
    const prepared = list.map((r) => ({
      row: r,
      request: prepareBody(r.request, r.requestBytes, opts),
      response: prepareBody(r.response, r.responseBytes ?? 0, opts),
    }));
    lines.push('', '| # | Time | Method | Status | Duration | Summary |', '| --- | --- | --- | --- | --- | --- |');
    prepared.forEach(({ row: r, request }, i) => {
      lines.push(
        `| ${i + 1} | ${formatClock(r.ts)} | \`${r.method}${r.tool ? ` \`${r.tool}\`` : ''}\` | ${STATUS_ICON[r.status]} ${r.status} | ${formatDuration(r.durationMs)} | ${cell(r.error ?? summaryOf(request))} |`,
      );
    });
    lines.push('');
    for (const { row: r, request, response } of prepared) {
      n++;
      lines.push(`### ${n}. \`${r.tool ?? r.method}\` — ${r.status} · ${formatDuration(r.durationMs)} · ${formatClock(r.ts)}`);
      if (r.error) {
        lines.push('', `**Error:** ${r.error}`);
      }
      lines.push('', '**Request**', '', codeBlock(request, r.requestBytes));
      lines.push('', '**Response**', '', codeBlock(response, r.responseBytes ?? 0));
      lines.push('', '---', '');
    }
  }
  return { content: `${lines.join('\n')}\n`, contentType: 'text/markdown; charset=utf-8' };
}

/** One-line summary of a request's params, taken from the prepared (redacted) body. */
function summaryOf(request: Body): string {
  if (isRecord(request.value) && request.value.params !== undefined) {
    return JSON.stringify(request.value.params);
  }
  return request.text ?? '';
}

function codeBlock(body: Body, bytes: number): string {
  if (body.omitted) {
    return `_[body omitted from export: ${bytes} bytes exceeds the limit]_`;
  }
  if (body.text === null) {
    return '_[no body]_';
  }
  const f = fence(body.text);
  return `${f}${body.value !== null ? 'json' : ''}\n${body.text}\n${f}`;
}

function errorsOf(rows: ExchangeRow[]): number {
  return rows.filter((r) => r.status === 'error' || r.status === 'isError' || r.status === 'aborted').length;
}
