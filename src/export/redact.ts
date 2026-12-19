/**
 * Best-effort secret redaction for exports. It cannot know every secret, but
 * it catches the common shapes that leak into issue reports.
 */
export const REDACTED = '[REDACTED]';

const SECRET_KEY_RE =
  /(api[-_]?key|access[-_]?key|token|secret|password|passwd|authorization|cookie|credential|private[-_]?key|client[-_]?secret|session[-_]?key)/i;

const SECRET_VALUE_RES: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
];

export function looksSecret(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

export function redactString(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE_RES) {
    out = out.replace(re, REDACTED);
  }
  return out;
}

/** Redact `"key": "value"` pairs whose key looks secret; for text that is not valid JSON. */
export function redactLooseText(text: string): string {
  const keyed = text.replace(
    /("(?:api[-_]?key|access[-_]?key|token|secret|password|passwd|authorization|cookie|credential|private[-_]?key|client[-_]?secret|session[-_]?key)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    `$1"${REDACTED}"`,
  );
  return redactString(keyed);
}

/** Deep-clone a JSON value, replacing secret-looking values. */
export function redactValue(value: unknown, keyHint?: string, depth = 0): unknown {
  if (depth > 64) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    if (keyHint && looksSecret(keyHint) && value.length > 0) {
      return REDACTED;
    }
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, keyHint, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k, depth + 1);
    }
    return out;
  }
  return value;
}
