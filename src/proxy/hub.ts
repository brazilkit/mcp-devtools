import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DevtoolsConfig, ServerDefinition } from '../config/types.ts';
import { DEFAULT_IDLE_TIMEOUT_MS } from '../config/types.ts';
import type { Store } from '../store/store.ts';
import { BodyTooLargeError, errorMessage, isJsonContentType, readBody, safeJsonParse } from '../util/json.ts';
import { isRecord } from '../util/jsonrpc.ts';
import { createRequestGuard } from '../panel/security.ts';
import type { HttpEndpointOptions } from './http/upstream.ts';
import { rpcError, sendJson, StreamableHttpIngress } from './http/ingress.ts';
import { ProxiedSession } from './session.ts';
import { connectUpstream } from './upstream.ts';
import type { Endpoint } from './stdio.ts';

export type HubLogLevel = 'info' | 'warn';

export interface HubOptions {
  config: DevtoolsConfig;
  store: Store;
  port: number;
  host: string;
  /** Handles every request that is not a server ingress route (the panel). */
  fallback: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  maxBodyBytes?: number;
  idleTimeoutMs?: number;
  /** Test hook: inject a custom fetch for HTTP upstreams. */
  http?: HttpEndpointOptions;
  /**
   * Terminal feedback: sessions opening and closing, and every request the hub
   * refuses, so a client that cannot connect can be diagnosed from here.
   * Never carries message bodies or credentials.
   */
  onlog?: (level: HubLogLevel, message: string) => void;
}

export interface Hub {
  server: Server;
  url: string;
  port: number;
  serverUrl(name: string): string;
  activeSessions(): number;
  close(): Promise<void>;
}

const MAX_REQUEST_BODY = 64 * 1024 * 1024;
const RESERVED_NAMES = new Set(['api', 'assets']);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface Binding {
  ingress: StreamableHttpIngress;
  session: ProxiedSession;
  lastActivity: number;
}

interface Mount {
  definition: ServerDefinition;
  bindings: Map<string, Binding>;
}

export function validateServerName(name: string): void {
  if (!NAME_RE.test(name) || RESERVED_NAMES.has(name.toLowerCase())) {
    throw new Error(
      `"${name}" is not a usable server name: use letters, digits, ".", "_" or "-" (and not "api"/"assets")`,
    );
  }
}

/**
 * The HTTP front door: one Streamable HTTP endpoint per configured server
 * (`/<name>/mcp`), each proxied to the real server, plus the panel.
 */
export async function startHub(opts: HubOptions): Promise<Hub> {
  const mounts = new Map<string, Mount>();
  for (const [name, definition] of Object.entries(opts.config.servers)) {
    validateServerName(name);
    mounts.set(name, { definition, bindings: new Map() });
  }
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let guard: (req: IncomingMessage) => boolean = () => true;
  const server = createServer((req, res) => {
    void route(req, res);
  });

  const log = (level: HubLogLevel, message: string): void => {
    opts.onlog?.(level, message);
  };

  /** Answer a request the hub will not serve, and say why in the terminal. */
  function refuse(res: ServerResponse, status: number, body: unknown, reason: string, level: HubLogLevel = 'warn'): void {
    log(level, reason);
    sendJson(res, status, body);
  }

  function findMount(pathname: string): { mount: Mount | null; name: string } {
    const path = pathname.replace(/\/+$/, '').replace(/^\/+/, '');
    const name = path.endsWith('/mcp') ? path.slice(0, -'/mcp'.length) : path;
    return { mount: mounts.get(name) ?? null, name };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!guard(req)) {
        refuse(
          res,
          403,
          { error: 'Forbidden: requests with a foreign Host or Origin header are rejected' },
          `rejected ${req.method} ${req.url ?? '/'}: Host "${req.headers.host ?? ''}"${req.headers.origin ? ` and Origin "${req.headers.origin}"` : ''} do not belong to this proxy`,
        );
        return;
      }
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      const { mount, name } = findMount(pathname);
      if (name && name !== '/') {
        if (!mount) {
          if (pathname.endsWith('/mcp')) {
            refuse(
              res,
              404,
              { error: `Unknown server "${name}". Configured: ${[...mounts.keys()].join(', ') || '(none)'}` },
              `rejected ${req.method} ${pathname}: no server named "${name}" (configured: ${[...mounts.keys()].join(', ') || 'none'})`,
            );
            return;
          }
        } else {
          if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
            res.setHeader('allow', 'GET, POST, DELETE');
            refuse(res, 405, rpcError(-32601, 'Method not allowed'), `rejected ${req.method} /${name}/mcp: only GET, POST and DELETE are spoken here`);
            return;
          }
          await handleIngress(req, res, mount, name);
          return;
        }
      }
      await opts.fallback(req, res);
    } catch (err) {
      log('warn', `${req.method} ${req.url ?? '/'} failed: ${errorMessage(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: errorMessage(err) });
      } else {
        res.end();
      }
    }
  }

  async function openBinding(mount: Mount, name: string): Promise<Binding> {
    const id = randomUUID();
    const upstream: Endpoint = await connectUpstream(mount.definition, opts.http);
    const session = new ProxiedSession({
      store: opts.store,
      name,
      mode: 'http',
      upstream: mount.definition,
      pid: process.pid,
    }, { maxBodyBytes: opts.maxBodyBytes });
    const ingress = new StreamableHttpIngress(id);
    const binding: Binding = { ingress, session, lastActivity: Date.now() };
    // The session closes itself from either end; make sure the map follows.
    const detach = (reason: string): void => {
      if (mount.bindings.delete(id)) {
        log('info', `session on "/${name}/mcp" closed: ${reason}`);
      }
    };
    session.attach(ingress, upstream);
    const onIngressClose = ingress.onclose;
    ingress.onclose = (info) => {
      detach(info?.reason ?? 'the client went away');
      onIngressClose?.(info);
    };
    const onUpstreamClose = upstream.onclose;
    upstream.onclose = (info) => {
      detach(`the server ${info?.reason ?? 'went away'}`);
      onUpstreamClose?.(info);
    };
    mount.bindings.set(id, binding);
    session.recorder.note('lifecycle', `session opened over HTTP (upstream: ${describeUpstream(mount.definition)})`);
    log('info', `client connected to "/${name}/mcp"`);
    return binding;
  }

  async function handleIngress(req: IncomingMessage, res: ServerResponse, mount: Mount, name: string): Promise<void> {
    const sessionId = header(req, 'mcp-session-id');
    let binding = sessionId ? mount.bindings.get(sessionId) : undefined;
    const at = `${req.method} /${name}/mcp`;

    if (req.method === 'POST') {
      if (!isJsonContentType(String(req.headers['content-type'] ?? ''))) {
        refuse(res, 415, rpcError(-32000, 'Unsupported Media Type: Content-Type must be application/json'), `rejected ${at}: Content-Type must be application/json, got "${req.headers['content-type'] ?? ''}"`);
        return;
      }
      let body: string;
      try {
        body = (await readBody(req, MAX_REQUEST_BODY)).toString('utf8');
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          refuse(res, 413, rpcError(-32000, `Request body exceeds ${err.limit} bytes`), `rejected ${at}: request body exceeds ${err.limit} bytes`);
          return;
        }
        refuse(res, 400, rpcError(-32700, 'Could not read the request body'), `rejected ${at}: could not read the request body (${errorMessage(err)})`);
        return;
      }
      const parsed = safeJsonParse(body);
      if (!parsed.ok) {
        refuse(res, 400, rpcError(-32700, `Parse error: ${parsed.error}`), `rejected ${at}: body is not JSON (${parsed.error})`);
        return;
      }
      if (sessionId && !binding) {
        // A client that ends its session just after the server went away is a normal race, not a problem.
        refuse(res, 404, rpcError(-32001, 'Session not found'), `${at} for session ${sessionId}, which has already ended`, 'info');
        return;
      }
      // Check the client before spawning anything, so a rejected request never leaks a session.
      const accept = String(req.headers['accept'] ?? '');
      if (!accept.includes('text/event-stream') && !accept.includes('application/json')) {
        refuse(res, 406, rpcError(-32000, 'Not Acceptable: client must accept application/json or text/event-stream'), `rejected ${at}: the client must accept application/json or text/event-stream, got "${accept}"`);
        return;
      }
      if (!binding) {
        // A session is created by the initialize request; later requests must carry its id.
        if (!(isRecord(parsed.value) && parsed.value.method === 'initialize')) {
          refuse(res, 400, rpcError(-32600, 'Bad Request: Mcp-Session-Id header required'), `rejected ${at}: a session starts with an initialize request, or carries Mcp-Session-Id`);
          return;
        }
        try {
          binding = await openBinding(mount, name);
        } catch (err) {
          refuse(res, 502, rpcError(-32603, `Cannot reach the server behind "${name}": ${errorMessage(err)}`), `cannot reach the server behind "${name}": ${errorMessage(err)}`);
          return;
        }
      }
      binding.lastActivity = Date.now();
      binding.ingress.handle(req, res, parsed.value);
      return;
    }

    // GET (server → client stream) or DELETE (end of session).
    if (!binding) {
      if (sessionId) {
        refuse(res, 404, rpcError(-32001, 'Session not found'), `${at} for session ${sessionId}, which has already ended`, 'info');
        return;
      }
      refuse(res, 400, rpcError(-32600, 'Bad Request: Mcp-Session-Id header required'), `rejected ${at}: ${req.method} needs the Mcp-Session-Id of an open session`);
      return;
    }
    binding.lastActivity = Date.now();
    binding.ingress.handle(req, res);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : opts.port;
  guard = createRequestGuard({ bindHost: opts.host, port });

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const mount of mounts.values()) {
      for (const binding of mount.bindings.values()) {
        if (now - binding.lastActivity > idleTimeoutMs) {
          void binding.session.close(`idle for ${Math.round(idleTimeoutMs / 60000)} minutes`);
        }
      }
    }
  }, 30_000);
  reaper.unref();

  const displayHost = opts.host === '0.0.0.0' || opts.host === '::' || opts.host === '' ? '127.0.0.1' : opts.host;
  const url = `http://${displayHost.includes(':') ? `[${displayHost}]` : displayHost}:${port}`;

  return {
    server,
    url,
    port,
    serverUrl: (name: string) => `${url}/${encodeURIComponent(name)}/mcp`,
    activeSessions: () => [...mounts.values()].reduce((n, m) => n + m.bindings.size, 0),
    async close(): Promise<void> {
      clearInterval(reaper);
      const sessions = [...mounts.values()].flatMap((m) => [...m.bindings.values()].map((b) => b.session));
      await Promise.allSettled(sessions.map((s) => s.close('hub stopped')));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function header(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (value === undefined || value === null) {
    return null;
  }
  const first = Array.isArray(value) ? value[0] : value;
  return first ? String(first) : null;
}

function describeUpstream(def: ServerDefinition): string {
  switch (def.type) {
    case 'stdio':
      return `stdio ${def.command}${def.args?.length ? ` ${def.args.join(' ')}` : ''}`;
    case 'sse':
      return `legacy SSE ${def.url}`;
    case 'http':
      return `Streamable HTTP ${def.url}`;
  }
}
