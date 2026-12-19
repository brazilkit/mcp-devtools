// Everything the CLI prints goes to stderr: on stdio transports stdout belongs
// to JSON-RPC and must never carry diagnostics.

const DEBUG = Boolean(process.env['MCP_DEVTOOLS_DEBUG']);

export function info(msg: string): void {
  process.stderr.write(`[mcp-devtools] ${msg}\n`);
}

export function warn(msg: string): void {
  process.stderr.write(`[mcp-devtools] warning: ${msg}\n`);
}

export function error(msg: string): void {
  process.stderr.write(`[mcp-devtools] error: ${msg}\n`);
}

export function debug(msg: string): void {
  if (DEBUG) {
    process.stderr.write(`[mcp-devtools:debug] ${msg}\n`);
  }
}
