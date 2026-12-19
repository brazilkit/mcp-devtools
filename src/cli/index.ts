import { COMMANDS, HELP, parseArgs, type ParsedArgs } from './args.ts';
import {
  CliError,
  cmdClear,
  cmdDemo,
  cmdImport,
  cmdList,
  cmdMock,
  cmdRun,
  cmdStart,
  cmdUi,
  cmdUse,
} from './commands.ts';
import { ConfigError } from '../config/load.ts';
import { error } from '../util/log.ts';
import { version } from '../util/version.ts';

/**
 * Entry point. Returns a process exit code. Anything printed goes to stderr,
 * because in `run` mode stdout carries the server's JSON-RPC.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const first = argv[0];
  if (first !== undefined && !first.startsWith('-') && !COMMANDS.has(first)) {
    // Shorthand: `mcp-devtools <server command> [args]` wraps the server.
    return cmdRun({ command: 'run', flags: {}, positionals: [...argv] });
  }

  const args = parseArgs(argv);
  if (args.flags['version']) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (args.flags['help'] || args.command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.command === 'version') {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  const command: string = args.command ?? 'start';
  switch (command) {
    case 'start':
      await cmdStart(args);
      return 0;
    case 'run':
      return cmdRun(args);
    case 'ui':
      await cmdUi(args);
      return 0;
    case 'demo':
      await cmdDemo(args);
      return 0;
    case 'mock':
      await cmdMock(args);
      return 0;
    case 'import':
      await cmdImport(args);
      return 0;
    case 'use':
      await cmdUse(args);
      return 0;
    case 'list':
      await cmdList(args);
      return 0;
    case 'clear':
      await cmdClear(args);
      return 0;
    default: {
      const unknown = args as ParsedArgs & { command: string };
      throw new CliError(`unknown command "${unknown.command}"`);
    }
  }
}

export function run(argv: readonly string[]): void {
  main(argv).then(
    (code) => {
      if (code !== 0) {
        process.exit(code);
      }
    },
    (err: unknown) => {
      const message = err instanceof ConfigError ? err.message : err instanceof Error ? err.message : String(err);
      error(message);
      process.exit(1);
    },
  );
}
