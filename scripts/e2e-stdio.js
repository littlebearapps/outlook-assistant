#!/usr/bin/env node
/**
 * Drive a FRESHLY SPAWNED outlook-assistant over stdio.
 *
 * A running MCP server holds the code it started with, so in-session tool calls
 * cannot verify a working-tree change. This spawns `index.js` per run and does a
 * full `initialize` -> `notifications/initialized` -> `tools/call` handshake.
 *
 * Usage: node scripts/e2e-stdio.js [--expect-error] <toolName> [argsJson]
 * E2E_SERVER selects a Node script instead of index.js for tests.
 * Credentials come from the environment (see .mcp.json).
 */
const { spawn } = require('child_process');
const path = require('path');
const { createInterface } = require('readline');
const { killAndDrain } = require('./docker-smoke');

const args = process.argv.slice(2);
const expectError = args[0] === '--expect-error';
if (expectError) args.shift();
const [toolName, json = '{}'] = args;
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS ?? 120000);

let toolArgs;
try {
  toolArgs = JSON.parse(json);
} catch {
  // Report bad usage below without echoing the caller's arguments.
}

if (
  !toolName?.trim() ||
  toolName.startsWith('-') ||
  args.length > 2 ||
  !toolArgs ||
  typeof toolArgs !== 'object' ||
  Array.isArray(toolArgs) ||
  !Number.isInteger(timeoutMs) ||
  timeoutMs < 1 ||
  timeoutMs > 2147483647
) {
  console.error(
    'usage: e2e-stdio.js [--expect-error] <toolName> [argsJson (object)]'
  );
  console.error(
    'E2E_SERVER selects a Node script. E2E_TIMEOUT_MS defaults to 120000.'
  );
  process.exitCode = 2;
} else {
  run();
}

function run() {
  const server =
    process.env.E2E_SERVER || path.join(__dirname, '..', 'index.js');
  const child = spawn(process.execPath, [server]);
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'e2e', version: '1' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: toolArgs },
    },
  ];

  let done = false;
  let killTimer;
  const timer = setTimeout(() => {
    console.error('TIMEOUT waiting for tool result');
    finish(1);
  }, timeoutMs);

  // Let both the server and our own stdout drain before exiting (#555).
  function finish(code) {
    done = true;
    process.exitCode = code;
    clearTimeout(timer);
    child.stdin.end();
    killTimer = setTimeout(() => killAndDrain(child), 1000);
  }

  child.on('error', (error) => console.error(error.message));
  child.on('close', () => {
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (!done) {
      console.error('Server closed before the tool reply');
      process.exitCode = 1;
    }
  });
  child.stdin.on('error', () => {}); // The server may already be gone.
  child.stderr.on('data', (chunk) => {
    if (process.env.E2E_VERBOSE) process.stderr.write(chunk);
  });

  child.stdout.setEncoding('utf8');
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (done) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.id === 1 && message.result) {
      console.error(
        `[serverInfo] ${JSON.stringify(message.result.serverInfo || {})}`
      );
    }
    if (message?.id !== 2) return;
    if (!message.error && !message.result) return;

    // Keep the full envelope, including _meta, even for an unexpected reply.
    console.log(JSON.stringify(message.result ?? { error: message.error }));
    const failed = message.error != null || message.result.isError === true;
    finish(failed === expectError ? 0 : 1);
  });

  child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
}
