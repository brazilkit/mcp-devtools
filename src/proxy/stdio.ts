import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { Transform, Writable, type TransformCallback } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'cross-spawn';
import type { EventLevel, UpstreamConfig } from '../store/types.ts';
import { errorMessage } from '../util/json.ts';

/** A line so large that parsing it would be pointless (and memory-hungry). */
const MAX_LINE_BUFFER = 32 * 1024 * 1024;

/**
 * Passes bytes through untouched while parsing complete lines on the side.
 * Used on stdio transports so the proxy never re-serialises what it forwards.
 */
export class LineTap extends Transform {
  private readonly onLine: (line: string) => void;
  private readonly onOversize: ((bytes: number) => void) | undefined;
  private buffer = '';
  private skipping = false;
  private readonly decoder = new TextDecoder();

  constructor(onLine: (line: string) => void, onOversize?: (bytes: number) => void) {
    super();
    this.onLine = onLine;
    this.onOversize = onOversize;
  }

  override _transform(chunk: Buffer | string, _enc: BufferEncoding, cb: TransformCallback): void {
    this.push(chunk);
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf('\n');
      this.emitLine(line);
    }
    if (this.buffer.length > MAX_LINE_BUFFER) {
      if (!this.skipping) {
        this.onOversize?.(this.buffer.length);
      }
      this.buffer = '';
      this.skipping = true;
    }
    cb();
  }

  override _flush(cb: TransformCallback): void {
    this.buffer += this.decoder.decode();
    this.emitLine(this.buffer);
    this.buffer = '';
    cb();
  }

  private emitLine(raw: string): void {
    if (this.skipping) {
      this.skipping = false;
      return;
    }
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim().length > 0) {
      this.onLine(line);
    }
  }
}

export interface EndpointCloseInfo {
  reason: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Endpoint {
  /** Send one JSON-RPC message. Resolves once handed to the transport. */
  send(msg: unknown): Promise<void | boolean>;
  close(): Promise<void>;
  onmessage: ((msg: unknown) => void) | null;
  onclose: ((info: EndpointCloseInfo) => void) | null;
  /** Transport notices worth recording. */
  onlog: ((level: EventLevel, text: string) => void) | null;
  /** stdio only: a line the server wrote to stderr. */
  onstderr?: ((level: EventLevel, line: string) => void) | null;
  /** stdio only: something the server wrote to stdout that is not JSON. */
  onraw?: ((text: string) => void) | null;
}

export function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) {
    return `killed by ${signal}`;
  }
  return `exited with code ${code ?? 'unknown'}`;
}

/**
 * Why a spawn failed, in terms of the configuration. A command that cannot be
 * found is nearly always a path typo, or several words entered as one argument
 * (how some clients' forms are filled in).
 */
export function explainSpawnError(err: unknown, command: string): string {
  if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
    return errorMessage(err);
  }
  const severalWords = /\s/.test(command) && !existsSync(command);
  return `"${command}" was not found${severalWords ? ' (it contains spaces: if it is several words, each one must be its own argument)' : ''}`;
}

export function inferLevel(line: string): EventLevel {
  if (/\b(error|exception|traceback|fatal|panic|critical)\b/i.test(line)) {
    return 'error';
  }
  if (/\bwarn(ing)?\b/i.test(line)) {
    return 'warn';
  }
  return 'info';
}

type StdioUpstream = Extract<UpstreamConfig, { type: 'stdio' }>;

/**
 * The real server, spawned as a child process and spoken to over stdio.
 */
export class StdioServerEndpoint implements Endpoint {
  onmessage: ((msg: unknown) => void) | null = null;
  onclose: ((info: EndpointCloseInfo) => void) | null = null;
  onlog: ((level: EventLevel, text: string) => void) | null = null;
  onstderr: ((level: EventLevel, line: string) => void) | null = null;
  onraw: ((text: string) => void) | null = null;

  private readonly cfg: StdioUpstream;
  private child: ChildProcess | null = null;
  private exited = false;
  private resolveExit: (() => void) | null = null;
  private readonly exitPromise: Promise<void>;

  constructor(cfg: StdioUpstream) {
    this.cfg = cfg;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    if (this.child) {
      return;
    }
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      env: { ...process.env, ...this.cfg.env },
      cwd: this.cfg.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout!.pipe(
      new LineTap((line) => this.deliver(line)),
    );
    child.stderr!.pipe(
      new LineTap((line) => this.onstderr?.(inferLevel(line), line)),
    );
    child.stdin!.on('error', (err) => {
      if (!this.exited) {
        this.onlog?.('warn', `server stdin error: ${err.message}`);
      }
    });
    // Node reports a failed spawn twice, as this error and then as an exit; the
    // error is the one that says why, so it decides what the exit is called.
    let spawnError: unknown = null;
    child.on('error', (err) => {
      spawnError = err;
      this.onlog?.('error', `cannot start server: ${explainSpawnError(err, this.cfg.command)}`);
    });
    child.on('close', (code, signal) => {
      this.exited = true;
      this.resolveExit?.();
      const reason = spawnError ? `could not be started (${explainSpawnError(spawnError, this.cfg.command)})` : describeExit(code, signal);
      this.onclose?.({ reason, code, signal });
    });
  }

  private deliver(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      // A classic stdio bug: the server wrote logs to stdout, which corrupts the
      // JSON-RPC stream. Surface it loudly instead of failing silently.
      this.onraw?.(`non-JSON output on stdout (breaks the MCP stdio transport): ${line.slice(0, 500)}`);
      return;
    }
    this.onmessage?.(msg);
  }

  async send(msg: unknown): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable || this.exited) {
      throw new Error('server stdin is closed');
    }
    stdin.write(`${JSON.stringify(msg)}\n`);
  }

  /** End stdin, wait briefly for a clean exit, then escalate to SIGTERM/SIGKILL. */
  async close(): Promise<void> {
    const child = this.child;
    if (!child || this.exited) {
      return;
    }
    this.onclose = null;
    child.stdin!.end();
    await this.waitForExit(2000);
    if (!this.exited) {
      child.kill('SIGTERM');
      await this.waitForExit(2000);
    }
    if (!this.exited) {
      child.kill('SIGKILL');
      await this.waitForExit(2000);
    }
  }

  private waitForExit(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      void this.exitPromise.then(done);
    });
  }
}

/**
 * A readable server name from a launch command, e.g.
 * `npx -y @scope/server-x` → `server-x`, `uvx --from git+https://…/serena serena start` → `serena`.
 */
export function deriveServerName(command: string, args: readonly string[] = []): string {
  const base = basename(command).toLowerCase().replace(/\.(cmd|bat|exe|ps1)$/, '');
  let rest = args;
  // `pnpm dlx x`, `deno run x`, `go run x`, `uv run x`
  if (['pnpm', 'deno', 'go', 'uv'].includes(base) && (args[0] === 'dlx' || args[0] === 'run')) {
    rest = args.slice(1);
  }
  const runner = ['npx', 'bunx', 'pnpx', 'dlx', 'uvx', 'pipx', 'pnpm', 'deno', 'go', 'uv'].includes(base);
  const interpreter = ['node', 'python', 'python3', 'py', 'bun'].includes(base) || base.startsWith('python3.');
  if (runner || interpreter) {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--') {
        continue;
      }
      if (arg === '-m') {
        const mod = rest[i + 1];
        return mod ? cleanName(mod) : base;
      }
      if (arg.startsWith('-')) {
        // Flags that take the package as their next argument.
        if (['--from', '--package', '-p', '--plugin', '-c', '--main'].includes(arg)) {
          i++;
        }
        continue;
      }
      return cleanName(packageName(arg));
    }
  }
  return cleanName(packageName(command));
}

function packageName(spec: string): string {
  let s = spec.replace(/\\/g, '/');
  s = s.slice(s.lastIndexOf('/') + 1);
  s = s.replace(/^git\+/, '').replace(/\.git$/, '');
  s = s.replace(/^@[^/]+\//, '');
  const at = s.lastIndexOf('@');
  if (at > 0) {
    s = s.slice(0, at);
  }
  return s.replace(/\.(py|js|mjs|cjs|ts|exe|cmd|bat|jar)$/, '');
}

function cleanName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'server';
}

/** A Writable that resolves writes only once they reached the real stdout. */
export class CountingStdout extends Writable {
  private inFlight = 0;
  private drained: (() => void) | null = null;

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.inFlight++;
    process.stdout.write(chunk, () => {
      this.inFlight--;
      cb();
      if (this.inFlight === 0 && this.drained) {
        const resolve = this.drained;
        this.drained = null;
        resolve();
      }
    });
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.whenDrained().then(() => cb(), cb);
  }

  /** Resolves when every chunk written so far has been flushed to stdout. */
  whenDrained(): Promise<void> {
    if (this.inFlight === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.drained = resolve;
    });
  }
}
