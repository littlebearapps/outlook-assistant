/**
 * Preload (`node -r`) for test/lifecycle.test.js: gives a few real tools
 * handlers that are slow, never answer, or crash the process, so index.js is
 * tested as it ships.
 */
const { TOOLS } = require('../../tools');

const SECRET = 'jane.doe@example.com AAMkAGI2THVSAAA private-subject';
const text = (value) => ({ content: [{ type: 'text', text: value }] });
const after = (ms, value) =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), ms);
  });

// Observe the grace period directly, even when the parent runs late (#609).
const schedule = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => {
  if (fn.name !== 'finish') return schedule(fn, ms, ...args);
  return schedule(() => {
    process.stderr.write(`stop timer fired after ${ms} ms\n`);
    fn(...args);
  }, ms);
};

const HANDLERS = {
  'list-events': () => {
    process.stderr.write('started list-events\n');
    return after(400, text('x'.repeat(1024 * 1024)));
  },
  'search-people': () => {
    process.stderr.write('started search-people\n');
    return after(60000, text('too late'));
  },
  'read-email': () => {
    setTimeout(() => {
      throw Object.assign(new TypeError(SECRET), { code: 'ETEST' });
    }, 10);
    return after(60000);
  },
  'get-mail-tips': () => {
    Promise.reject(new Error(`${SECRET}\n    at x (/tmp/${SECRET}.js:1:1)`));
    return after(60000);
  },
  'find-meeting-rooms': () => {
    Promise.reject(SECRET);
    return after(60000);
  },
  // A broken pipe that isn't the client's, and a failed stdout that is
  // not a broken pipe
  attachments: () => {
    setTimeout(() => {
      throw Object.assign(new Error(SECRET), { code: 'EPIPE' });
    }, 10);
    return after(60000);
  },
  folders: () => {
    process.stdout.destroy(Object.assign(new Error(SECRET), { code: 'EIO' }));
    return after(60000);
  },
};

for (const tool of TOOLS) {
  if (HANDLERS[tool.name]) {
    tool.handler = HANDLERS[tool.name];
    tool.inputSchema = { type: 'object', properties: {} };
  }
}
