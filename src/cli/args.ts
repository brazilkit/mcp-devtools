export const COMMANDS = new Set([
  'start',
  'run',
  'ui',
  'demo',
  'mock',
  'import',
  'use',
  'list',
  'clear',
  'help',
  'version',
]);

/** Flags that take their value as the next argument. */
const VALUE_FLAGS = new Set([
  '--config',
  '--db',
  '--port',
  '--host',
  '--name',
  '--client',
  '--path',
  '--out',
  '--mode',
  '--bin',
  '--session',
]);

export interface ParsedArgs {
  command: string | null;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (VALUE_FLAGS.has(arg)) {
        const value = argv[i + 1];
        if (value === undefined || (value.startsWith('--') && !VALUE_FLAGS.has(value))) {
          throw new Error(`flag ${arg} needs a value`);
        }
        flags[arg.slice(2)] = value;
        i++;
      } else {
        flags[arg.slice(2)] = true;
      }
    } else if (arg === '-h') {
      flags['help'] = true;
    } else if (arg === '-v') {
      flags['version'] = true;
    } else {
      positionals.push(arg);
    }
  }
  const command = COMMANDS.has(positionals[0] ?? '') ? (positionals.shift() as string) : null;
  return { command, flags, positionals };
}

export function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export const HELP = `MCP DevTools — a local observability panel for MCP developers.

It sits between an MCP client and the real servers, records every message,
and gives you a timeline, replay, mock and export.

Usage:
  mcp-devtools                       Start the hub (proxies + panel) using the config
  mcp-devtools start [options]       Same as above
  mcp-devtools run -- <server cmd>   Wrap one stdio server in place (zero config)
  mcp-devtools <server cmd>          Shorthand for "run --"
  mcp-devtools ui                    Panel only (shows what other proxies recorded)
  mcp-devtools demo                  Start a demo server, record sample traffic, open the panel
  mcp-devtools mock --session <id>   Run a stdio server that replays a recording
  mcp-devtools import --client <id>  Import servers from a client's MCP config
  mcp-devtools use --client <id>     Print the client config that points here
  mcp-devtools list                  List recorded sessions
  mcp-devtools clear                 Delete recordings
  mcp-devtools version | help

Options:
  --config <file>   Config file (default: ./mcp-devtools.config.json, then ~/.mcp-devtools/config.json)
  --db <file>       SQLite file for recordings (default: ~/.mcp-devtools/records.db)
  --port <n>        Panel and proxy port (default: 9223)
  --host <addr>     Bind address (default: 127.0.0.1 — do not expose this publicly)
  --name <name>     run: server name shown in the panel
  --no-open         Do not open the browser
  --no-ui           run: do not host the panel from the tap
  --client <id>     import/use: zcode, claude-desktop, claude-code, cursor, vscode, cline, windsurf
  --path <file>     import: a client config to read (default: the client's own file)
  --out <file>      import: where to write (default: ./mcp-devtools.config.json)
  --mode <mode>     use: http (default) or stdio
  --bin <cmd>       use: how to launch mcp-devtools (default: "npx -y @brazilkit/mcp-devtools")
  --session <id>    mock: the session to replay (default: latest)
  --yes             clear: skip the confirmation prompt
  -v, --version     Print the version
  -h, --help        Show this help

Learn more: https://github.com/brazilkit/mcp-devtools
`;
