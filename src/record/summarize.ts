import type { ExchangeStatus } from '../store/types.ts';
import { formatBytes, singleLine } from '../util/json.ts';
import { isRecord } from '../util/jsonrpc.ts';

interface ContentBlockSummary {
  text: string[];
  markers: string[];
}

function describeContent(content: unknown[]): ContentBlockSummary {
  const text: string[] = [];
  const markers: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      markers.push(String(block));
      continue;
    }
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') {
          text.push(block.text);
        } else {
          markers.push('[text]');
        }
        break;
      case 'image':
      case 'audio': {
        const bytes = typeof block.data === 'string' ? Math.floor((block.data.length * 3) / 4) : 0;
        markers.push(`[${String(block.type)} ${String(block.mimeType ?? '')} ${formatBytes(bytes)}]`);
        break;
      }
      case 'resource': {
        const resource = block.resource;
        if (isRecord(resource)) {
          markers.push(`[resource ${String(resource.uri ?? '')}]`);
        } else {
          markers.push('[resource]');
        }
        break;
      }
      default:
        markers.push(JSON.stringify(block));
    }
  }
  return { text, markers };
}

export function statusOf(response: unknown, method: string): ExchangeStatus {
  if (!isRecord(response)) {
    return 'error';
  }
  if ('error' in response) {
    return 'error';
  }
  if (method === 'tools/call' && isRecord(response.result) && response.result.isError === true) {
    return 'isError';
  }
  return 'success';
}

function firstText(result: unknown): string | null {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return null;
  }
  for (const block of result.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      return block.text;
    }
  }
  return null;
}

/** One line explaining why an exchange failed. */
export function errorSummary(response: unknown, method: string, max = 300): string | null {
  if (!isRecord(response)) {
    return 'Malformed response';
  }
  if (isRecord(response.error)) {
    const e = response.error;
    const code = typeof e.code === 'number' ? ` (code ${e.code})` : '';
    return singleLine(`${typeof e.message === 'string' ? e.message : 'JSON-RPC error'}${code}`, max);
  }
  if (statusOf(response, method) === 'isError') {
    return singleLine(firstText(response.result) ?? 'Tool reported isError', max) || null;
  }
  return null;
}

export function summarizeParams(params: unknown, max = 160): string | null {
  if (params === undefined) {
    return null;
  }
  let text: string;
  try {
    text = JSON.stringify(params) ?? '';
  } catch {
    text = String(params);
  }
  return singleLine(text, max) || null;
}

/** One-line preview of a response: the text it returned plus markers for binary blocks. */
export function summarizeResult(response: unknown, max = 200): string | null {
  if (!isRecord(response) || 'error' in response) {
    return null;
  }
  const result = response.result;
  let text: string;
  if (isRecord(result) && Array.isArray(result.content)) {
    const { text: parts, markers } = describeContent(result.content);
    text = [parts.join(' ').trim(), ...markers].filter(Boolean).join(' ');
    if (text === '' && result.structuredContent !== undefined) {
      text = JSON.stringify(result.structuredContent);
    }
  } else {
    try {
      text = JSON.stringify(result) ?? '';
    } catch {
      text = String(result);
    }
  }
  return singleLine(text, max) || '(empty)';
}
