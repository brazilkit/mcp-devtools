import type { UpstreamConfig } from '../store/types.ts';
import { StdioServerEndpoint } from './stdio.ts';
import { LegacySseUpstream, StreamableHttpUpstream, type HttpEndpointOptions } from './http/upstream.ts';
import type { Endpoint } from './stdio.ts';

/**
 * Connect to the real server using whichever transport it speaks.
 * Resolves once the connection is usable (spawned, or the SSE endpoint known).
 */
export async function connectUpstream(cfg: UpstreamConfig, opts: HttpEndpointOptions = {}): Promise<Endpoint> {
  switch (cfg.type) {
    case 'stdio': {
      const endpoint = new StdioServerEndpoint(cfg);
      endpoint.start();
      return endpoint;
    }
    case 'http':
      return new StreamableHttpUpstream(cfg.url, { headers: cfg.headers, ...opts });
    case 'sse': {
      const endpoint = new LegacySseUpstream(cfg.url, { headers: cfg.headers, ...opts });
      await endpoint.start();
      return endpoint;
    }
  }
}
