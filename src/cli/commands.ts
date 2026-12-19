import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import {
  CLIENT_PRESETS,
  buildUseSnippet,
  clientConfigPaths,
  findClientConfig,
  findPreset,
  readServerConfig,
  type ServerEntry,
} from '../config/clients.ts';
import { loadConfig } from '../config/load.ts';
import { DEFAULT_RETENTION_DAYS, type DevtoolsConfig, type ServerDefinition } from '../config/types.ts';
import { playDemoTraffic } from '../demo/traffic.ts';
import { runMock } from '../mock/mock.ts';
import { createPanelHandler } from '../panel/router.ts';
import { startPanel, type PanelServer } from '../panel/server.ts';
import { startHub, type HubLogLevel } from '../proxy/hub.ts';
import { runTap } from '../proxy/tap.ts';
import { Store } from '../store/store.ts';
import { flagString, type ParsedArgs } from './args.ts';
import { info, warn } from '../util/log.ts';
import { openBrowser } from '../util/open.ts';
import { DEFAULT_HOST, DEFAULT_PORT, APP_DIR, defaultDbPath } from '../util/paths.ts';
import { version } from '../util/version.ts';

const DEFAULT_BIN = 'npx -y @brazilkit/mcp-devtools';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const CLIENT_IDS = CLIENT_PRESETS.map((p) => p.id).join(', ');
const DEMO_PORT = 9230;

export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

function describe(def: ServerDefinition): string {
  switch (def.type) {
    case 'stdio':
      return `stdio  ${def.command}${def.args?.length ? ` ${def.args.join(' ')}` : ''}`;
    case 'sse':
      return `SSE    ${def.url}`;
    case 'http':
      return `HTTP   ${def.url}`;
  }
}

/** The client's own entry settings (e.g. `timeoutMs`) travel with the server, so `use` can put them back. */
function withClientOptions(entry: ServerEntry): ServerDefinition {
  return entry.extra ? { ...entry.definition, clientOptions: entry.extra } : entry.definition;
}

function dbPathOf(args: ParsedArgs): string {
  return flagString(args.flags, 'db') ?? defaultDbPath();
}

function openStore(args: ParsedArgs): Store {
  return Store.open(dbPathOf(args));
}

function resolvePort(args: ParsedArgs, config: DevtoolsConfig): number {
  const raw = flagString(args.flags, 'port');
  const port = raw !== undefined ? Number(raw) : (config.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(`invalid port: ${raw}`);
  }
  return port;
}

function applyRetention(store: Store, config: DevtoolsConfig): void {
  const days = config.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (days > 0) {
    store.prune(Date.now() - days * 24 * 60 * 60 * 1000);
  }
  store.pruneChanges(Date.now() - 24 * 60 * 60 * 1000);
}

function wantsOpen(args: ParsedArgs, config: DevtoolsConfig): boolean {
  return args.flags['no-open'] !== true && config.open !== false;
}

function warnIfExposed(host: string): void {
  if (!LOOPBACK.has(host)) {
    warn(`bound to ${host}: anyone who can reach this port can call your MCP servers and read your recordings`);
  }
}

/** What the hub reports reaches the terminal: refused requests as warnings, sessions as notes. */
function hubLog(level: HubLogLevel, message: string): void {
  if (level === 'warn') {
    warn(message);
  } else {
    info(message);
  }
}

function onSignal(stop: () => Promise<void>): void {
  let stopping = false;
  const handle = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGINT', handle);
  process.once('SIGTERM', handle);
}

function isAddrInUse(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE';
}

export async function cmdStart(args: ParsedArgs): Promise<void> {
  const loaded = loadConfig({ path: flagString(args.flags, 'config') });
  const config = loaded.config;
  const port = resolvePort(args, config);
  const host = flagString(args.flags, 'host') ?? config.host ?? DEFAULT_HOST;
  const dbPath = dbPathOf(args);
  const store = openStore(args);
  applyRetention(store, config);
  const panel = createPanelHandler({ store, mode: 'hub', port, dbPath, hubServers: config.servers });
  let hub: Awaited<ReturnType<typeof startHub>>;
  try {
    hub = await startHub({
      config,
      store,
      port,
      host,
      fallback: panel,
      maxBodyBytes: config.maxBodyBytes,
      idleTimeoutMs: config.idleTimeoutMs,
      onlog: hubLog,
    });
  } catch (err) {
    if (isAddrInUse(err)) {
      throw new CliError(
        `port ${port} is already in use — another panel or tap is probably running. Open http://127.0.0.1:${port}, or pass --port.`,
      );
    }
    throw err;
  }
  info(`MCP DevTools ${version()}`);
  info(`panel   ${hub.url}`);
  if (loaded.sources.length > 0) {
    info(`config  ${loaded.sources.join(', ')}`);
  }
  const names = Object.keys(config.servers);
  if (names.length === 0) {
    info('no servers configured yet — add them to mcp-devtools.config.json, or run: mcp-devtools import --client cursor');
  } else {
    info('servers (point your MCP client here)');
    for (const [name, def] of Object.entries(config.servers)) {
      info(`  ${name.padEnd(22)} ${hub.serverUrl(name)}   ${describe(def)}`);
    }
  }
  warnIfExposed(host);
  if (wantsOpen(args, config)) {
    openBrowser(hub.url);
  }
  onSignal(async () => {
    await hub.close();
    store.close();
  });
  await new Promise<void>(() => undefined);
}

export async function cmdRun(args: ParsedArgs): Promise<number> {
  const command = args.positionals[0];
  if (!command) {
    throw new CliError('run needs the server to wrap, e.g. mcp-devtools run -- npx -y some-mcp-server');
  }
  const serverArgs = args.positionals.slice(1);
  const config = loadConfig({ path: flagString(args.flags, 'config') }).config;
  const dbPath = dbPathOf(args);
  const store = openStore(args);
  const port = resolvePort(args, config);
  const noUi = args.flags['no-ui'] === true;

  // Host the panel from the tap when nothing else does, so recordings are
  // viewable without a separate command. Never fatal: proxying matters more.
  const held: { panel: PanelServer | null } = { panel: null };
  let announced = false;
  const ensurePanel = async (): Promise<void> => {
    if (noUi || held.panel) {
      return;
    }
    try {
      held.panel = await startPanel({ store, mode: 'ui', dbPath, port });
      info(`panel   ${held.panel.url}`);
      announced = true;
    } catch (err) {
      if (isAddrInUse(err)) {
        if (!announced) {
          info(`panel   http://127.0.0.1:${port} (already running)`);
          announced = true;
        }
      } else {
        warn(`panel not started: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  await ensurePanel();
  const retry = setInterval(() => void ensurePanel(), 10_000);
  retry.unref();

  const result = await runTap({
    store,
    command,
    args: serverArgs,
    // The shorthand form has no room for flags, so the name can come from the environment.
    name: flagString(args.flags, 'name') ?? process.env['MCP_DEVTOOLS_NAME'],
    maxBodyBytes: config.maxBodyBytes,
  });
  clearInterval(retry);
  await held.panel?.close().catch(() => undefined);
  store.close();
  return result.code;
}

export async function cmdUi(args: ParsedArgs): Promise<void> {
  const config = loadConfig({ path: flagString(args.flags, 'config') }).config;
  const port = resolvePort(args, config);
  const host = flagString(args.flags, 'host') ?? DEFAULT_HOST;
  const dbPath = dbPathOf(args);
  const store = openStore(args);
  applyRetention(store, config);
  let panel: PanelServer;
  try {
    panel = await startPanel({ store, mode: 'ui', dbPath, port, host });
  } catch (err) {
    if (isAddrInUse(err)) {
      throw new CliError(`port ${port} is already in use — a panel is probably already at http://127.0.0.1:${port}`);
    }
    throw err;
  }
  info(`MCP DevTools ${version()} — panel at ${panel.url}`);
  warnIfExposed(host);
  if (wantsOpen(args, config)) {
    openBrowser(panel.url);
  }
  onSignal(async () => {
    await panel.close();
    store.close();
  });
  await new Promise<void>(() => undefined);
}

/**
 * `demo`: start a bundled example server behind the proxy, record a scripted
 * set of sessions through it, and open the panel. The quickest way to see what
 * the tool does; it keeps its own database so real recordings are untouched.
 */
export async function cmdDemo(args: ParsedArgs): Promise<void> {
  const dbPath = flagString(args.flags, 'db') ?? join(homedir(), APP_DIR, 'demo.db');
  const port = resolvePort(args, { port: DEMO_PORT, servers: {} });
  const store = Store.open(dbPath);
  const server = [new URL('../demo/server.js', import.meta.url), new URL('../demo/server.ts', import.meta.url)]
    .map((u) => fileURLToPath(u))
    .find((p) => existsSync(p));
  if (!server) {
    throw new CliError('the bundled demo server is missing from this installation');
  }
  const config: DevtoolsConfig = { servers: { demo: { type: 'stdio', command: process.execPath, args: [server] } } };
  const panel = createPanelHandler({ store, mode: 'hub', port, dbPath, hubServers: config.servers });
  let hub: Awaited<ReturnType<typeof startHub>>;
  try {
    // The demo's own traffic would be noise; only complaints reach the terminal.
    hub = await startHub({ config, store, port, host: DEFAULT_HOST, fallback: panel, onlog: (level, message) => void (level === 'warn' && warn(message)) });
  } catch (err) {
    if (isAddrInUse(err)) {
      throw new CliError(`port ${port} is already in use — is a demo already running at http://127.0.0.1:${port}? Or pass --port.`);
    }
    throw err;
  }
  info(`MCP DevTools demo ${version()} — panel at ${hub.url}`);
  info(`demo server: ${hub.serverUrl('demo')}`);
  info(`recordings go to ${dbPath} (delete with: mcp-devtools clear --db "${dbPath}" --yes)`);
  const traffic = await playDemoTraffic(hub);
  info(`recorded a scripted session${traffic.replayedExchangeId ? ' and a replay' : ''} — press Ctrl+C to stop`);
  if (wantsOpen(args, { servers: {} })) {
    openBrowser(hub.url);
  }
  onSignal(async () => {
    await hub.close();
    store.close();
  });
  await new Promise<void>(() => undefined);
}

export async function cmdMock(args: ParsedArgs): Promise<void> {
  const store = openStore(args);
  const wanted = flagString(args.flags, 'session');
  const name = flagString(args.flags, 'name');
  let sessionId = wanted && wanted !== 'latest' ? wanted : null;
  if (!sessionId) {
    const latest = store.listSessions({ limit: 1, name })[0];
    if (!latest) {
      throw new CliError('no recorded sessions yet');
    }
    sessionId = latest.id;
    info(`mocking session ${sessionId} (${latest.name}, ${new Date(latest.startedAt).toLocaleString()})`);
  }
  try {
    await runMock({ store, sessionId });
  } finally {
    store.close();
  }
}

export async function cmdImport(args: ParsedArgs): Promise<void> {
  const clientId = flagString(args.flags, 'client');
  let path = flagString(args.flags, 'path') ?? null;
  let presetLabel = clientId ?? 'custom';
  if (!path) {
    if (!clientId) {
      throw new CliError('pass --client <id> or --path <file>');
    }
    const preset = findPreset(clientId);
    if (!preset) {
      throw new CliError(`unknown client "${clientId}". Known: ${CLIENT_IDS}`);
    }
    presetLabel = preset.label;
    path =
      findClientConfig(preset) ??
      (() => {
        throw new CliError(`could not find the ${preset.label} config (looked in ${clientConfigPaths(preset).join(' or ')})`);
      })();
  }
  const { entries, skipped } = readServerConfig(path);
  if (entries.length === 0) {
    throw new CliError(`no usable servers in ${path}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`);
  }
  const sensitive = entries.some(
    (e) =>
      (e.definition.type === 'stdio' && e.definition.env && Object.keys(e.definition.env).length > 0) ||
      ('headers' in e.definition && e.definition.headers !== undefined),
  );
  const explicitOut = flagString(args.flags, 'out');
  const out = explicitOut ?? join(process.cwd(), sensitive ? 'mcp-devtools.config.local.json' : 'mcp-devtools.config.json');
  const existing = existsSync(out) ? loadConfig({ path: out }).config : { servers: {} };
  const merged: DevtoolsConfig = {
    ...existing,
    servers: { ...existing.servers, ...Object.fromEntries(entries.map((e) => [e.name, withClientOptions(e)])) },
  };
  writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`);
  info(`imported ${entries.length} server(s) from ${presetLabel} config ${path}`);
  for (const e of entries) {
    info(`  ${e.name.padEnd(22)} ${describe(e.definition)}`);
  }
  if (skipped.length > 0) {
    warn(`skipped: ${skipped.join('; ')}`);
  }
  info(`written to ${out}`);
  if (sensitive && !explicitOut) {
    info('some servers carry env vars or headers, so the config went to the git-ignored *.local.json file');
  }
  info(`next: "mcp-devtools start", then "mcp-devtools use --client ${clientId ?? '<id>'}"`);
}

export async function cmdUse(args: ParsedArgs): Promise<void> {
  const clientId = flagString(args.flags, 'client');
  if (!clientId) {
    throw new CliError(`pass --client <id>. Known: ${CLIENT_IDS}`);
  }
  const preset = findPreset(clientId);
  if (!preset) {
    throw new CliError(`unknown client "${clientId}". Known: ${CLIENT_IDS}`);
  }
  const loaded = loadConfig({ path: flagString(args.flags, 'config') });
  const entries = Object.entries(loaded.config.servers).map(([name, definition]) => ({
    name,
    definition,
    extra: definition.clientOptions,
  }));
  if (entries.length === 0) {
    throw new CliError('no servers configured — run "mcp-devtools import --client <id>" first, or add servers to mcp-devtools.config.json');
  }
  const port = resolvePort(args, loaded.config);
  const mode = flagString(args.flags, 'mode') ?? (preset.supportsUrl ? 'http' : 'stdio');
  if (mode !== 'http' && mode !== 'stdio') {
    throw new CliError(`--mode must be http or stdio, got "${mode}"`);
  }
  if (mode === 'http' && !preset.supportsUrl) {
    warn(`${preset.label} cannot connect to HTTP servers; using the stdio wrapper instead`);
  }
  const bin = (flagString(args.flags, 'bin') ?? DEFAULT_BIN).split(/\s+/).filter(Boolean);
  process.stdout.write(buildUseSnippet(entries, preset, { mode: mode === 'http' && preset.supportsUrl ? 'http' : 'stdio', port, bin }));
  info(`paste it into ${preset.target}`);
}

export async function cmdList(args: ParsedArgs): Promise<void> {
  const store = openStore(args);
  const sessions = store.listSessions({ limit: 200, name: flagString(args.flags, 'name') });
  if (sessions.length === 0) {
    info('no recorded sessions');
    return;
  }
  const header = ['SESSION', 'SERVER', 'MODE', 'CALLS', 'ERRORS', 'CLIENT', 'STARTED', 'ENDED'];
  const rows = sessions.map((s) => [
    s.id.slice(-12),
    s.name,
    s.mode,
    String(s.calls),
    String(s.errors),
    s.client ?? '—',
    new Date(s.startedAt).toLocaleString(),
    s.endedAt === null ? 'live' : s.endReason ?? 'ended',
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  process.stdout.write(`${line(header)}\n`);
  for (const row of rows) {
    process.stdout.write(`${line(row)}\n`);
  }
  store.close();
}

export async function cmdClear(args: ParsedArgs): Promise<void> {
  if (args.flags['yes'] !== true) {
    if (!process.stdin.isTTY) {
      throw new CliError('refusing to delete all recordings without --yes');
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const answer: string = await new Promise((resolve) => {
      process.stderr.write('Delete ALL recorded sessions? This cannot be undone. [y/N] ');
      rl.once('line', resolve);
    });
    rl.close();
    if (answer.trim().toLowerCase() !== 'y') {
      info('cancelled');
      return;
    }
  }
  const store = openStore(args);
  store.clearAll();
  store.close();
  info('all recordings deleted');
}
