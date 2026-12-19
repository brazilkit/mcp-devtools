import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, parseServerDefinition } from './load.ts';
import type { ServerDefinition } from './types.ts';
import { isRecord } from '../util/jsonrpc.ts';

type ConfigContext = { cwd: string; home: string; appData: string | undefined };

export interface ClientPreset {
  id: string;
  label: string;
  /** Where the servers sit in the snippet `use` prints: a top-level key, or `mcp.servers` when nested. */
  key: 'mcpServers' | 'servers' | 'mcp.servers';
  /** Whether the client can connect to Streamable HTTP URLs. */
  supportsUrl: boolean;
  /** Whether the client wants URL entries spelled out with a `type`. */
  typedUrl: boolean;
  /** Where the config lives, most relevant first. */
  paths: (ctx: ConfigContext) => string[];
  /** Where the `use` snippet goes, for the hint printed next to it. */
  target: string;
}

const claudeDesktopPaths = ({ home, appData }: ConfigContext): string[] => [
  process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : join(appData ?? join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'),
];

const CLAUDE_DESKTOP_TARGET = 'claude_desktop_config.json, under "mcpServers"';

export const CLIENT_PRESETS: ClientPreset[] = [
  {
    id: 'zcode',
    label: 'ZCode',
    key: 'mcp.servers',
    supportsUrl: true,
    typedUrl: true,
    // ZCode reads .zcode first and falls back to .agents/mcp.json only when that scope has no servers.
    paths: ({ cwd, home }) => [
      join(home, '.zcode', 'cli', 'config.json'),
      join(home, '.agents', 'mcp.json'),
      join(cwd, '.zcode', 'config.json'),
      join(cwd, 'zcode.json'),
      join(cwd, '.agents', 'mcp.json'),
    ],
    target: '~/.zcode/cli/config.json (or <repo>/.zcode/config.json), under "mcp" → "servers"',
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    key: 'mcpServers',
    supportsUrl: false,
    typedUrl: false,
    paths: claudeDesktopPaths,
    target: CLAUDE_DESKTOP_TARGET,
  },
  {
    id: 'cline',
    label: 'Cline',
    key: 'mcpServers',
    supportsUrl: false,
    typedUrl: false,
    paths: claudeDesktopPaths,
    target: CLAUDE_DESKTOP_TARGET,
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    key: 'mcpServers',
    supportsUrl: true,
    typedUrl: false,
    paths: ({ cwd, home }) => [join(cwd, '.mcp.json'), join(home, '.claude.json')],
    target: '~/.claude.json (or <repo>/.mcp.json), under "mcpServers"',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    key: 'mcpServers',
    supportsUrl: true,
    typedUrl: false,
    paths: ({ cwd, home }) => [join(cwd, '.cursor', 'mcp.json'), join(home, '.cursor', 'mcp.json')],
    target: '~/.cursor/mcp.json (or <repo>/.cursor/mcp.json), under "mcpServers"',
  },
  {
    id: 'vscode',
    label: 'VS Code',
    key: 'servers',
    supportsUrl: true,
    typedUrl: true,
    paths: ({ cwd, home, appData }) => [
      join(cwd, '.vscode', 'mcp.json'),
      process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
        : join(appData ?? join(home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json'),
    ],
    target: 'mcp.json in the VS Code user profile (or <repo>/.vscode/mcp.json), under "servers"',
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    key: 'mcpServers',
    supportsUrl: true,
    typedUrl: false,
    paths: ({ home }) => [join(home, '.codeium', 'windsurf', 'mcp_config.json')],
    target: '~/.codeium/windsurf/mcp_config.json, under "mcpServers"',
  },
];

export function findPreset(id: string): ClientPreset | undefined {
  return CLIENT_PRESETS.find((p) => p.id === id);
}

export function clientConfigPaths(preset: ClientPreset, cwd: string = process.cwd()): string[] {
  return preset.paths({
    cwd,
    home: homedir(),
    appData: process.env['APPDATA'],
  });
}

export function findClientConfig(preset: ClientPreset, cwd: string = process.cwd()): string | null {
  return clientConfigPaths(preset, cwd).find((p) => existsSync(p)) ?? null;
}

export interface ServerEntry {
  name: string;
  definition: ServerDefinition;
  /**
   * Entry fields that describe the client's own settings rather than the
   * server (e.g. `timeoutMs`); they are carried on to whatever `use` prints.
   */
  extra?: Record<string, unknown>;
}

/** Fields that say how to reach or launch the server, plus the client settings this tool already carries for it. */
const SERVER_FIELDS = new Set(['command', 'args', 'env', 'cwd', 'url', 'headers', 'type', 'transport', 'disabled', 'clientOptions']);

/** The object holding a client's servers, wherever the client keeps it. */
function serverContainer(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) {
    return null;
  }
  for (const container of [raw.mcpServers, raw.servers, isRecord(raw.mcp) ? raw.mcp.servers : undefined]) {
    if (isRecord(container)) {
      return container;
    }
  }
  return null;
}

/** Read a client's MCP config, finding the servers under `mcpServers`, `servers` or `mcp.servers`. */
export function readServerConfig(path: string): { entries: ServerEntry[]; skipped: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const container = serverContainer(raw);
  if (!container) {
    throw new ConfigError(`${path} has no "mcpServers", "servers" or "mcp.servers" object`);
  }
  const entries: ServerEntry[] = [];
  const skipped: string[] = [];
  for (const [name, def] of Object.entries(container)) {
    try {
      const definition = parseServerDefinition(name, def);
      if (definition) {
        const extra = isRecord(def) ? Object.fromEntries(Object.entries(def).filter(([key]) => !SERVER_FIELDS.has(key))) : {};
        entries.push({ name, definition, ...(Object.keys(extra).length ? { extra } : {}) });
      } else {
        skipped.push(`${name} (disabled)`);
      }
    } catch (err) {
      skipped.push(`${name} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { entries, skipped };
}

export interface UseOptions {
  mode: 'http' | 'stdio';
  port: number;
  /** Command that launches mcp-devtools, split into words. */
  bin: string[];
}

/** `type` on an entry, for clients that want the transport spelled out. */
function transportType(preset: ClientPreset, type: 'stdio' | 'http' | 'sse'): Record<string, unknown> {
  return preset.typedUrl ? { type } : {};
}

/** Wrap the servers in the container the client reads. */
function snippetContainer(key: ClientPreset['key'], servers: Record<string, unknown>): Record<string, unknown> {
  return key === 'mcp.servers' ? { mcp: { servers } } : { [key]: servers };
}

/**
 * The client-side config that points at the proxy: URLs when the client
 * supports Streamable HTTP, otherwise a stdio command that wraps the server.
 */
export function buildUseSnippet(entries: ServerEntry[], preset: ClientPreset, opts: UseOptions): string {
  const servers: Record<string, unknown> = {};
  for (const { name, definition, extra } of entries) {
    if (opts.mode === 'http' && preset.supportsUrl) {
      servers[name] = {
        ...transportType(preset, 'http'),
        url: `http://127.0.0.1:${opts.port}/${encodeURIComponent(name)}/mcp`,
        ...extra,
      };
    } else if (definition.type !== 'stdio') {
      // Nothing to wrap: a remote server keeps its own URL.
      servers[name] = { ...transportType(preset, definition.type), url: definition.url, ...(definition.headers ? { headers: definition.headers } : {}), ...extra };
    } else {
      servers[name] = {
        ...transportType(preset, 'stdio'),
        command: opts.bin[0],
        args: [...opts.bin.slice(1), 'run', '--name', name, '--', definition.command, ...(definition.args ?? [])],
        ...(definition.env ? { env: definition.env } : {}),
        ...extra,
      };
    }
  }
  return `${JSON.stringify(snippetContainer(preset.key, servers), null, 2)}\n`;
}
