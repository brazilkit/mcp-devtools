// A stdio server that misbehaves the way real ones do: it logs to stdout.
import { createInterface } from 'node:readline';

console.log('hello from console.log'); // the bug: stdout is the JSON-RPC channel
process.stderr.write('noisy-server starting\n');
setTimeout(() => console.log('another stray log line'), 20);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  const msg = JSON.parse(line);
  if (msg.id === undefined) {
    return;
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`);
});
