import { existsSync, readFileSync } from 'node:fs';
import { isRecord } from '../util/jsonrpc.ts';
import { globalConfigPath, projectConfigFiles } from '../util/paths.ts';
import type { ClientOptions, DevtoolsConfig, ServerDefinition } from './types.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Expand VS Code style `${env:NAME}` / `${env:NAME:-default}` references. */
export function expandEnv(value: string): string {
  return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
    const fromEnv = process.env[name];
    if (fromEnv !== undefined) {
      return fromEnv;
    }
    return fallback !== undefined ? fallback : '';
  });
}

function strRecord(raw: unknown, what: string): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new ConfigError(`${what} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = typeof v === 'string' ? expandEnv(v) : JSON.stringify(v);
  }
  return out;
}

/**
 * Accepts both this tool's own definition and the common client shape
 * (`{ command, args, env }` or `{ url, headers }`), so client configs can be
 * pasted as-is.
 */
export function parseServerDefinition(name: string, raw: unknown): ServerDefinition | null {
  if (!isRecord(raw)) {
    throw new ConfigError(`server "${name}" must be an object`);
  }
  if (raw.disabled === true) {
    return null;
  }
  if (raw.clientOptions !== undefined && !isRecord(raw.clientOptions)) {
    throw new ConfigError(`server "${name}": clientOptions must be an object`);
  }
  const clientOptions: ClientOptions = isRecord(raw.clientOptions) ? { clientOptions: raw.clientOptions } : {};
  if (typeof raw.url === 'string') {
    const legacy = raw.transport === 'sse' || raw.type === 'sse' || raw.type === 'http+sse';
    const headers = strRecord(raw.headers, `server "${name}": headers`);
    return { type: legacy ? 'sse' : 'http', url: expandEnv(raw.url), ...(headers ? { headers } : {}), ...clientOptions };
  }
  if (typeof raw.command === 'string') {
    if (raw.args !== undefined && !Array.isArray(raw.args)) {
      throw new ConfigError(`server "${name}": args must be an array`);
    }
    const env = strRecord(raw.env, `server "${name}": env`);
    return {
      type: 'stdio',
      command: expandEnv(raw.command),
      ...(raw.args !== undefined ? { args: raw.args.map((a) => expandEnv(String(a))) } : {}),
      ...(env ? { env } : {}),
      ...(typeof raw.cwd === 'string' ? { cwd: expandEnv(raw.cwd) } : {}),
      ...clientOptions,
    };
  }
  throw new ConfigError(`server "${name}" needs either "command" (stdio) or "url" (HTTP)`);
}

function parseConfigFile(path: string): DevtoolsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) {
    throw new ConfigError(`${path} must contain a JSON object`);
  }
  // Client-style files: the servers may sit under "mcpServers" or "servers".
  const serversRaw = raw.servers ?? raw.mcpServers ?? {};
  if (!isRecord(serversRaw)) {
    throw new ConfigError(`${path}: "servers" must be an object`);
  }
  const servers: Record<string, ServerDefinition> = {};
  for (const [name, def] of Object.entries(serversRaw)) {
    const parsed = parseServerDefinition(name, def);
    if (parsed) {
      servers[name] = parsed;
    }
  }
  const config: DevtoolsConfig = { servers };
  for (const key of ['port', 'host', 'open', 'retentionDays', 'maxBodyBytes', 'idleTimeoutMs'] as const) {
    if (raw[key] !== undefined) {
      (config as unknown as Record<string, unknown>)[key] = raw[key];
    }
  }
  if (config.port !== undefined && !(Number.isInteger(config.port) && config.port > 0 && config.port < 65536)) {
    throw new ConfigError(`${path}: "port" must be a valid port number`);
  }
  return config;
}

function merge(base: DevtoolsConfig, override: DevtoolsConfig): DevtoolsConfig {
  return { ...base, ...override, servers: { ...base.servers, ...override.servers } };
}

export interface LoadedConfig {
  config: DevtoolsConfig;
  sources: string[];
}

/**
 * Without `path`: the global file, then every project file in order of
 * precedence. Settings override and servers merge by name, so a git-ignored
 * `*.local.json` can adjust a committed config instead of replacing it.
 */
export function loadConfig(opts: { path?: string; cwd?: string } = {}): LoadedConfig {
  if (opts.path) {
    if (!existsSync(opts.path)) {
      throw new ConfigError(`config file not found: ${opts.path}`);
    }
    return { config: parseConfigFile(opts.path), sources: [opts.path] };
  }
  let config: DevtoolsConfig = { servers: {} };
  const sources: string[] = [];
  for (const file of [globalConfigPath(), ...projectConfigFiles(opts.cwd)]) {
    if (file && existsSync(file)) {
      config = merge(config, parseConfigFile(file));
      sources.push(file);
    }
  }
  return { config, sources };
}
