import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_DIR = '.mcp-devtools';

export function defaultDbPath(): string {
  return process.env['MCP_DEVTOOLS_DB'] ?? join(homedir(), APP_DIR, 'records.db');
}

export function globalConfigPath(): string {
  return join(homedir(), APP_DIR, 'config.json');
}

/** Project config files from lowest to highest precedence. Every one that exists is layered. */
export const PROJECT_CONFIG_FILES = ['.mcp-devtools.json', 'mcp-devtools.config.json', 'mcp-devtools.config.local.json'];

/** Project config files in `cwd`, lowest precedence first. */
export function projectConfigFiles(cwd: string = process.cwd()): string[] {
  return PROJECT_CONFIG_FILES.map((name) => join(cwd, name)).filter((file) => existsSync(file));
}

export const DEFAULT_PORT = 9223;
export const DEFAULT_HOST = '127.0.0.1';
