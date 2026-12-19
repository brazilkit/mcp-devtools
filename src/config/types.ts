export type ServerDefinition =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: 'http'; url: string; headers?: Record<string, string> }
  | { type: 'sse'; url: string; headers?: Record<string, string> };

export interface DevtoolsConfig {
  port?: number;
  host?: string;
  /** Open the panel in a browser when the hub starts. Default true. */
  open?: boolean;
  /** Delete finished sessions older than this many days. 0 disables. */
  retentionDays?: number;
  /** Largest request/response body kept in full. */
  maxBodyBytes?: number;
  /** Close HTTP sessions with no traffic for this long. 0 disables. */
  idleTimeoutMs?: number;
  servers: Record<string, ServerDefinition>;
}

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
