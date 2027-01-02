/**
 * How the server process ends (#457): real `node index.js` children.
 */
jest.setTimeout(60_000);

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENTRY = path.join(__dirname, '..', 'index.js');
const PRELOAD = path.join(__dirname, 'helpers', 'lifecycle-preload.js');

let home;
let child;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-lifecycle-'));
});

afterEach(() => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  fs.rmSync(home, { recursive: true, force: true });
});

/** Start the server and wait until it listens. */
async function start(extraEnv = {}) {
  const env = { ...process.env, USE_TEST_MODE: 'true', HOME: home };
  delete env.OUTLOOK_DEBUG;
  child = spawn(process.execPath, ['-r', PRELOAD, ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, ...extraEnv },
  });
  const run = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    run.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    run.stderr += chunk;
    if (run.stderr.includes('stop timer fired')) {
      run.timerFiredAt ??= performance.now();
    }
  });
  run.exited = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      run.closedAt = performance.now();
      resolve({ code, signal });
    });
  });
  run.sees = async (pattern) => {
    while (!pattern.test(run.stderr)) {
      if (child.exitCode !== null) throw new Error(`exited: ${run.stderr}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
  };
  run.replies = () =>
    run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  run.call = (id, name) =>
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })}\n`
    );
  await run.sees(/connected and listening/);
  return run;
}

/** Call a tool and wait until its handler has certainly started. */
async function startCall(run, id, name) {
  run.call(id, name);
  await run.sees(new RegExp(`started ${name}`));
}

// Allow for a busy test runner, but catch a second wait after the timer (#609).
function expectTimedStop(run) {
  expect(run.stderr).toContain('stop timer fired after 1500 ms');
  expect(run.stderr).toContain('Stopped with 1 tool call unfinished');
  expect(run.closedAt - run.timerFiredAt).toBeLessThan(5000);
}

describe('stop signals', () => {
  test.each(['SIGTERM', 'SIGINT'])(
    '%s: an idle server exits 0',
    async (sig) => {
      const run = await start();
      child.kill(sig);
      const { code, signal } = await run.exited;
      expect({ code, signal }).toEqual({ code: 0, signal: null });
      expect(run.stderr).not.toContain('stop timer fired');
      expect(run.stderr).toContain(`${sig} received; stopping`);
    }
  );

  test('the answer to a call in progress still arrives, whole', async () => {
    const run = await start();
    await startCall(run, 7, 'list-events');
    child.kill('SIGTERM');
    expect(await run.exited).toMatchObject({ code: 0, signal: null });
    const [reply] = run.replies();
    expect(reply.id).toBe(7);
    expect(reply.result.content[0].text).toHaveLength(1024 * 1024);
    expect(run.stderr).not.toContain('unfinished');
  });

  test('a call that does not finish is given up after a short wait', async () => {
    const run = await start();
    await startCall(run, 7, 'search-people');
    child.kill('SIGTERM');
    const { code, signal } = await run.exited;
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expectTimedStop(run);
  });

  test('no new call is taken on once stopping', async () => {
    const run = await start();
    await startCall(run, 7, 'list-events');
    child.kill('SIGTERM');
    await run.sees(/stopping/);
    run.call(8, 'list-events');
    await run.exited;
    expect(run.replies().map((reply) => reply.id)).toEqual([7]);
  });

  test.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ])('a second %s stops at once', async (sig, expected) => {
    const run = await start();
    await startCall(run, 7, 'search-people');
    child.kill(sig);
    await run.sees(/stopping/);
    child.kill(sig);
    const { code } = await run.exited;
    expect(code).toBe(expected);
    expect(run.stderr).not.toContain('stop timer fired');
  });
});

test('closing stdin ends the server with 0, after a call in progress', async () => {
  const run = await start();
  await startCall(run, 7, 'list-events');
  child.stdin.end();
  expect(await run.exited).toMatchObject({ code: 0, signal: null });
  expect(run.replies()[0].id).toBe(7);
});

describe('the client goes away during a call', () => {
  const GONE = 'Client disconnected; stopping';

  test.each([
    ['only stdout closes', []],
    ['stdin closes too', ['stdin']],
    ['every stream closes', ['stdin', 'stderr']],
  ])('%s: a clean stop, not a crash', async (_label, others) => {
    const run = await start();
    await startCall(run, 7, 'list-events');
    for (const name of ['stdout', ...others]) child[name].destroy();
    expect(await run.exited).toMatchObject({ code: 0, signal: null });
    if (!others.includes('stderr')) expect(run.stderr).toContain(GONE);
    expect(run.stderr).not.toMatch(/crash|EPIPE|unfinished/i);
  });

  test('another call gets the same short wait as for a signal', async () => {
    const run = await start();
    await startCall(run, 7, 'search-people');
    await startCall(run, 8, 'list-events');
    child.stdout.destroy();
    await run.sees(/Client disconnected/);
    const { code } = await run.exited;
    expect(code).toBe(0);
    expectTimedStop(run);
  });

  test('after a stop signal it changes nothing', async () => {
    const run = await start();
    await startCall(run, 7, 'list-events');
    child.kill('SIGTERM');
    await run.sees(/stopping/);
    child.stdout.destroy();
    expect(await run.exited).toMatchObject({ code: 0, signal: null });
    expect(run.stderr).not.toMatch(/crash|disconnected/i);
  });
});

describe('crashes', () => {
  const CASES = [
    [
      'an uncaught exception',
      'read-email',
      /^Server crashed: uncaughtException TypeError ETEST at test\/helpers\/lifecycle-preload\.js:\d+$/,
    ],
    [
      'an unhandled rejection',
      'get-mail-tips',
      /^Server crashed: unhandledRejection Error at test\/helpers\/lifecycle-preload\.js:\d+$/,
    ],
    [
      'a rejection with something other than an Error',
      'find-meeting-rooms',
      /^Server crashed: unhandledRejection \w+ ERR_UNHANDLED_REJECTION$/,
    ],
    [
      "a broken pipe that is not the client's",
      'attachments',
      /^Server crashed: uncaughtException Error EPIPE at test\/helpers\/lifecycle-preload\.js:\d+$/,
    ],
    [
      'any other error on stdout',
      'folders',
      /^Server crashed: uncaughtException Error EIO at test\/helpers\/lifecycle-preload\.js:\d+$/,
    ],
  ];

  test.each(CASES)('%s logs one line and exits 1', async (_l, tool, line) => {
    const run = await start();
    const before = run.stderr.length;
    run.call(7, tool);
    expect(await run.exited).toMatchObject({ code: 1, signal: null });
    const lines = run.stderr.slice(before).trim().split('\n');
    expect(lines).toEqual([expect.stringMatching(line)]);
    expect(run.stderr).not.toMatch(/jane|example\.com|AAMk|private-subject/);
  });

  test('OUTLOOK_DEBUG adds the detail, redacted', async () => {
    const run = await start({ OUTLOOK_DEBUG: 'true' });
    run.call(7, 'read-email');
    expect(await run.exited).toMatchObject({ code: 1 });
    expect(run.stderr).toMatch(/\[debug\] .*TypeError: <redacted-email>/);
    expect(run.stderr).not.toContain('jane.doe');
  });
});
