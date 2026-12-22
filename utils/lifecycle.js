/**
 * How the server process ends (#457).
 *
 * - The client closes stdin: nothing keeps the event loop alive once the
 *   calls in progress are done, so Node exits 0 by itself.
 * - SIGTERM or SIGINT: take no new calls, let the ones in progress answer for
 *   up to STOP_LIMIT_MS, then exit 0 (being stopped is not a failure). A
 *   second signal exits at once with the shell's 128 + signal number.
 * - The client closes stdout, so an answer can't be written (EPIPE): stop the
 *   same way and exit 0. The client going away is not a crash.
 * - An uncaught exception or unhandled rejection: one log line, then exit 1,
 *   which is Node's own outcome. The state is unknown, so it never carries on.
 */
const os = require('os');
const path = require('path');
const { log } = require('./logger');

/**
 * Longest wait for calls in progress. The MCP SDK's client sends SIGKILL two
 * seconds after SIGTERM, so this has to be done well before that.
 */
const STOP_LIMIT_MS = 1500;

const ROOT = path.join(__dirname, '..') + path.sep;

let callsInProgress = 0;
let whenIdle = null;

/**
 * Wrap a request handler so a stop signal waits for the calls it is running.
 * @template {Function} T
 * @param {T} handler
 * @returns {T}
 */
function trackCalls(handler) {
  return async (...args) => {
    callsInProgress += 1;
    try {
      return await handler(...args);
    } finally {
      callsInProgress -= 1;
      if (callsInProgress === 0 && whenIdle) whenIdle();
    }
  };
}

function finish() {
  if (callsInProgress > 0) {
    log.info(
      `Stopped with ${callsInProgress} tool ${callsInProgress === 1 ? 'call' : 'calls'} unfinished`
    );
  }
  process.exit(0);
}

let stopping = false;

function stop(reason) {
  stopping = true;
  log.info(`${reason}; stopping`);
  process.stdin.pause(); // no new calls
  setTimeout(finish, STOP_LIMIT_MS);
  // The SDK writes the answer just after the handler settles; the empty write
  // calls back once everything before it has gone out.
  whenIdle = () => setImmediate(() => process.stdout.write('', finish));
  if (callsInProgress === 0) whenIdle();
}

function onSignal(signal) {
  if (stopping) process.exit(128 + os.constants.signals[signal]);
  stop(`${signal} received`);
}

function onStdoutError(error) {
  if (error.code !== 'EPIPE') crash(error, 'uncaughtException');
  if (!stopping) stop('Client disconnected');
}

/** A client that is gone doesn't read the log either: carry on without it. */
function onStderrError(error) {
  if (error.code !== 'EPIPE') crash(error, 'uncaughtException');
}

/**
 * Where in our own code an error was thrown (`email/search.js:120`), or ''.
 * The message comes first in a stack and can hold anything, so it is cut off
 * before looking for a frame.
 * @param {Error} error
 * @returns {string}
 */
function crashSite(error) {
  const stack = String(error.stack || '');
  const message = String(error.message || '');
  const start = stack.indexOf(message);
  if (start === -1) return '';
  for (const line of stack.slice(start + message.length).split('\n')) {
    const from = line.indexOf(ROOT);
    const frame =
      from !== -1 &&
      /^([\w./\\-]{1,100}\.js):(\d+):\d+\)?$/.exec(
        line.slice(from + ROOT.length)
      );
    if (frame && !frame[1].includes('node_modules')) {
      return `${frame[1].split(path.sep).join('/')}:${frame[2]}`;
    }
  }
  return '';
}

/**
 * The crash line: kind, error class, code and place. Never the message, which
 * can quote arguments, addresses, IDs or a Graph response.
 * @param {unknown} error
 * @param {string} origin - `uncaughtException` or `unhandledRejection`
 * @returns {string}
 */
function crashLine(error, origin) {
  const parts = [`Server crashed: ${origin}`];
  if (error instanceof Error) {
    parts.push(/^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error');
    if (/^[A-Z][A-Z0-9_]{1,39}$/.test(error.code)) parts.push(error.code);
    const site = crashSite(error);
    if (site) parts.push(`at ${site}`);
  }
  return parts.join(' ');
}

function crash(error, origin) {
  try {
    log.info(crashLine(error, origin));
    log.debug('Crash detail:', error);
  } finally {
    process.exit(1);
  }
}

/** Install the signal, disconnect and crash handlers. Called once, by index.js. */
function installProcessHandlers() {
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  process.stdout.on('error', onStdoutError);
  process.stderr.on('error', onStderrError);
  // Node hands unhandled rejections to this handler too, with their origin.
  process.on('uncaughtException', crash);
}

module.exports = { installProcessHandlers, trackCalls };
