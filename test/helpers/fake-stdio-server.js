/**
 * Stand-in for docker-smoke and e2e-stdio. The smoke tests give settings as
 * JSON, e.g. node fake-stdio-server.js '{"version":"0.0.1","tools":3}'.
 * As a container runtime, 'run' serves normally and 'rm' never returns.
 */
const { createInterface } = require('readline');
const pkg = require('../../package.json');

const [arg = '{}'] = process.argv.slice(2);

// Force a chunk boundary inside the emoji (#555).
function splitWrite(stream, text) {
  const bytes = Buffer.from(`${text}\n`);
  const cut = bytes.indexOf('📧') + 2;
  stream.write(bytes.subarray(0, cut));
  setTimeout(() => stream.write(bytes.subarray(cut)), 50);
}

function call(name) {
  if (name === 'quit') process.exit(0);
  if (name === 'silent') return;
  if (name === 'linger') {
    setInterval(() => {}, 1000);
    console.log(JSON.stringify({ id: 2, result: { content: [] } }));
    return;
  }
  const result = {
    content: [{ type: 'text', text: '📧'.padEnd(2000000, 'x') }],
    _meta: { full: true },
  };
  splitWrite(process.stdout, JSON.stringify({ id: 2, result }));
  process.stdin.on('end', () => console.error('stdin closed'));
}

function serve({
  name = 'outlook-assistant',
  version = pkg.version,
  tools = 22,
  exitCode = 0,
  signal,
  linger,
  split,
}) {
  const results = {
    1: { serverInfo: { name, version } },
    2: { tools: Array.from({ length: tools }, (_, n) => ({ name: `t${n}` })) },
  };
  if (split) results[2].tools[0].name = '📧';
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'tools/call') return call(params.name);
    if (!results[id]) return;
    const reply = JSON.stringify({ jsonrpc: '2.0', id, result: results[id] });
    if (split && id === 2) {
      splitWrite(process.stderr, '📧');
      splitWrite(process.stdout, reply);
    } else {
      console.log(reply);
    }
  });
  process.stdin.on('end', () => {
    if (linger) setInterval(() => {}, 1000);
    if (signal) process.kill(process.pid, signal);
    process.exitCode = exitCode;
  });
}

if (arg === 'rm') setInterval(() => {}, 1000);
else serve(arg === 'run' ? {} : JSON.parse(arg));
