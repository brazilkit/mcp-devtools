import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { DEFAULT_HOST, DEFAULT_PORT } from '../util/paths.ts';
import { sendJson } from '../proxy/http/ingress.ts';
import { createRequestGuard } from './security.ts';
import { createPanelHandler, type PanelOptions } from './router.ts';

export interface PanelServerOptions extends Omit<PanelOptions, 'port'> {
  port?: number;
  host?: string;
}

export interface PanelServer {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

/** A standalone panel: just the UI and API, reading whatever the proxies recorded. */
export async function startPanel(opts: PanelServerOptions): Promise<PanelServer> {
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  let guard: (req: IncomingMessage) => boolean = () => true;
  const handler = createPanelHandler({ ...opts, port });
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!guard(req)) {
      sendJson(res, 403, { error: 'Forbidden: requests with a foreign Host or Origin header are rejected' });
      return;
    }
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : port;
  guard = createRequestGuard({ bindHost: host, port: actualPort });
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
