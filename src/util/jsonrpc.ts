export type Direction = 'c2s' | 's2c';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type JsonRpcId = string | number;

export type Classified =
  | { kind: 'request'; id: JsonRpcId; method: string }
  | { kind: 'notification'; method: string }
  | { kind: 'response'; id: JsonRpcId; isError: boolean }
  | { kind: 'invalid' };

/**
 * Classify a single JSON-RPC message by shape, without validating it against a
 * schema. The proxy must stay transparent, so anything unusual is treated as
 * "invalid" and passed through untouched rather than rejected.
 */
export function classifyMessage(msg: unknown): Classified {
  if (!isRecord(msg)) {
    return { kind: 'invalid' };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = msg.id;
  const idOk = typeof id === 'string' || typeof id === 'number';
  if (typeof msg.method === 'string') {
    return hasId && idOk
      ? { kind: 'request', id, method: msg.method }
      : { kind: 'notification', method: msg.method };
  }
  if (hasId && idOk && ('result' in msg || 'error' in msg)) {
    return { kind: 'response', id, isError: 'error' in msg };
  }
  return { kind: 'invalid' };
}

/** Identity key for a JSON-RPC id: `1` and `"1"` are different ids. */
export function rpcKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

export function opposite(direction: Direction): Direction {
  return direction === 'c2s' ? 's2c' : 'c2s';
}

/** Iterate the JSON-RPC messages in a payload (batching was allowed in 2025-03-26). */
export function* flattenMessages(msg: unknown): Generator<unknown> {
  // Nested arrays are not valid JSON-RPC; they are surfaced as-is and logged as raw.
  if (Array.isArray(msg)) {
    yield* msg;
  } else {
    yield msg;
  }
}

/**
 * A short "what was addressed" label for a request: the tool or prompt name,
 * or the resource URI.
 */
export function targetOf(method: string, params: unknown): string | null {
  if (!isRecord(params)) {
    return null;
  }
  if (method.startsWith('resources/')) {
    return typeof params.uri === 'string' ? params.uri : null;
  }
  return typeof params.name === 'string' ? params.name : null;
}
