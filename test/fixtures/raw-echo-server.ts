// A dependency-free stdio JSON-RPC server used as a transparency oracle: it
// answers every request by echoing it, and deliberately accepts unknown
// methods and unknown fields — which a spec-validating server would reject.
import { createInterface } from 'node:readline';

process.stderr.write('raw-echo-server ready\n');

const send = (msg: unknown): void => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) {
    return;
  }
  const msg = JSON.parse(line);
  if (msg.id === undefined || msg.method === undefined) {
    return; // notifications and responses are not answered
  }
  const reply = (): void => send({ jsonrpc: '2.0', id: msg.id, result: { echo: msg } });

  switch (msg.method) {
    case 'crash':
      // Exit without answering, like a server hitting a fatal error.
      process.exit(3);
    case 'ask':
      // A server-initiated request riding on the open request stream.
      send({ jsonrpc: '2.0', id: 9001, method: 'test/pingClient', params: { n: 1 } });
      reply();
      return;
    case 'slow':
      setTimeout(reply, Number(msg.params?.ms ?? 50));
      return;
    default:
      reply();
  }
});
