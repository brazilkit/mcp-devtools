import type { IncomingMessage } from 'node:http';

export interface GuardOptions {
  /** Host the server is bound to (e.g. 127.0.0.1, 0.0.0.0). */
  bindHost: string;
  port: number;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * Builds the check every request to the panel or the ingress must pass.
 *
 * - DNS-rebinding protection: when bound to loopback, only loopback Host
 *   headers are accepted, so a page on `evil.example` resolving to 127.0.0.1
 *   cannot reach the proxy.
 * - Cross-origin protection: a request carrying an `Origin` must be same-origin
 *   with its `Host`, so a web page cannot call the replay or clear API.
 */
export function createRequestGuard(opts: GuardOptions): (req: IncomingMessage) => boolean {
  const loopbackOnly = LOOPBACK_HOSTS.includes(opts.bindHost);
  const allowedHosts = new Set(LOOPBACK_HOSTS.flatMap((h) => [h, `${h}:${opts.port}`]));
  return (req) => {
    const host = (req.headers['host'] ?? '').trim().toLowerCase();
    if (loopbackOnly && !allowedHosts.has(host)) {
      return false;
    }
    const origin = req.headers['origin'];
    if (origin !== undefined) {
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        return false;
      }
      if (originHost !== host) {
        return false;
      }
    }
    return true;
  };
}
