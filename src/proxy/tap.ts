import { spawn } from 'cross-spawn';
import { startSession } from '../record/recorder.ts';
import type { Store } from '../store/store.ts';
import { warn } from '../util/log.ts';
import { CountingStdout, LineTap, deriveServerName, describeExit, explainSpawnError, inferLevel } from './stdio.ts';

export interface TapOptions {
  store: Store;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  name?: string;
  maxBodyBytes?: number;
  onSession?: (sessionId: string) => void;
}

export interface TapResult {
  code: number;
  sessionId: string;
}

/** How long a server gets to exit on its own after the client closes stdin. */
const STDIN_EOF_GRACE_MS = 5000;

/**
 * stdio → stdio proxy. The client launches this instead of the server; bytes
 * are forwarded untouched while every complete line is recorded.
 *
 * Resolves when the server has exited and stdout has been flushed. Nothing is
 * ever written to stdout except the server's own output.
 */
export function runTap(opts: TapOptions): Promise<TapResult> {
  return new Promise<TapResult>((resolve, reject) => {
    const name = opts.name ?? deriveServerName(opts.command, opts.args);
    const commandLine = [opts.command, ...opts.args].join(' ');
    const recorder = startSession(
      opts.store,
      {
        name,
        mode: 'stdio',
        upstream: { type: 'stdio', command: opts.command, args: opts.args, env: opts.env, cwd: opts.cwd },
        pid: process.pid,
      },
      { maxBodyBytes: opts.maxBodyBytes },
    );
    const sessionId = recorder.session.id;
    opts.onSession?.(sessionId);
    recorder.note('lifecycle', `tap started for "${name}": ${commandLine}`);

    const child = spawn(opts.command, opts.args, {
      env: { ...process.env, ...opts.env },
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = new CountingStdout();
    let outFinished = false;
    out.on('finish', () => {
      outFinished = true;
    });

    const stdinTap = new LineTap(
      (line) => recorder.record('c2s', line),
      (bytes) => recorder.note('raw', `skipped an oversized client line (${bytes} bytes)`, { direction: 'c2s', level: 'warn' }),
    );
    const stdoutTap = new LineTap(
      (line) => recorder.record('s2c', line),
      (bytes) => recorder.note('raw', `skipped an oversized server line (${bytes} bytes)`, { direction: 's2c', level: 'warn' }),
    );
    const stderrTap = new LineTap((line) => {
      recorder.note('stderr', line, { direction: 's2c', level: inferLevel(line) });
    });

    let closed = false;
    let eofTimer: NodeJS.Timeout | null = null;

    const finish = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
      closed = true;
      if (eofTimer) {
        clearTimeout(eofTimer);
      }
      process.stdin.unpipe(stdinTap);
      const outcome = spawnError ? `could not be started (${explainSpawnError(spawnError, opts.command)})` : describeExit(code, signal);
      recorder.note('lifecycle', `server ${outcome}`);
      recorder.end(`server ${outcome}`);
      // Don't exit while the last response is still buffered: wait for stdout.
      if (!outFinished) {
        await new Promise<void>((done) => out.once('finish', done));
      }
      resolve({ code: code ?? (signal ? 1 : 0), sessionId });
    };

    let spawnError: unknown = null;
    // Node reports a failed spawn twice, as this error and then as an exit; the
    // error is the one that says why, so it decides what the exit is called.
    const onChildError = (err: Error): void => {
      spawnError = err;
      const why = `cannot start server: ${explainSpawnError(err, opts.command)}`;
      warn(why);
      recorder.note('lifecycle', why, { level: 'error' });
    };

    try {
      process.stdin.pipe(stdinTap).pipe(child.stdin!);
      child.stdout!.pipe(stdoutTap).pipe(out);
      child.stderr!.pipe(stderrTap).pipe(process.stderr);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    child.stdin!.on('error', () => {
      // EPIPE: the server is gone and its exit will end the tap.
    });
    child.stdin!.on('finish', () => {
      // The client closed stdin. Give the server a moment to exit on its own.
      eofTimer = setTimeout(() => {
        if (!closed) {
          child.kill('SIGTERM');
        }
      }, STDIN_EOF_GRACE_MS);
    });
    child.on('error', onChildError);
    child.on('close', (code, signal) => {
      if (closed) {
        return;
      }
      void finish(code, signal).catch(reject);
    });

    const forward = (signal: NodeJS.Signals): void => {
      if (!closed) {
        child.kill(signal);
      }
    };
    process.once('SIGINT', () => forward('SIGINT'));
    process.once('SIGTERM', () => forward('SIGTERM'));
  });
}
