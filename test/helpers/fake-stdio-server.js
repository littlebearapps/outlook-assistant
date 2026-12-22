/**
 * A stand-in stdio server for the docker-smoke tests: it answers `initialize`
 * and `tools/list` with the values it is given, and exits when stdin closes.
 *
 *   node fake-stdio-server.js '{"version":"0.0.1","tools":3}'
 *
 * It also stands in for a container runtime: `run …` answers like a healthy
 * server and `rm …` never returns.
 *
 * Values come in as an argument, never by building source code from them.
 */
const pkg = require('../../package.json');

const [arg = '{}'] = process.argv.slice(2);

function serve({
  name = 'outlook-assistant',
  version = pkg.version,
  tools = 22,
}) {
  const results = {
    1: { serverInfo: { name, version } },
    2: { tools: Array.from({ length: tools }, (_, n) => ({ name: `t${n}` })) },
  };
  let buffer = '';
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const { id } = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (!results[id]) continue;
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: results[id] }));
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (arg === 'rm') setInterval(() => {}, 1000);
else serve(arg === 'run' ? {} : JSON.parse(arg));
