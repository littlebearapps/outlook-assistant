// A wrapper exits but its descendant keeps the pipes open, so the child
// never emits close. Use fake time so the regression can't hang Jest (#555).
jest.mock('child_process', () => ({ spawn: jest.fn() }));

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { exchange } = require('../../scripts/docker-smoke');

const replies = '{"id":1,"result":{}}\n{"id":2,"result":{"content":[]}}\n';
let child;
const originalCode = process.exitCode;

beforeEach(() => {
  jest.useFakeTimers();
  child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn(),
    unref: jest.fn(),
    exitCode: null,
    signalCode: null,
  });
  spawn.mockReturnValue(child);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  process.exitCode = originalCode;
});

function checkShutdown(delay) {
  jest.advanceTimersByTime(delay);
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(child.stdout.destroyed).toBe(false);
  jest.advanceTimersByTime(1000);
  expect(child.stdin.destroyed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
}

test.each([true, false])('smoke test ends (timeout=%s)', async (timeout) => {
  const result = exchange(['wrapper'], { timeoutMs: 500 });
  if (!timeout) child.stdout.write(replies);
  checkShutdown(timeout ? 500 : 3000);
  await expect(result).resolves.toMatchObject({ timedOut: timeout });
});

test('smoke test keeps a failed exit even with inherited pipes', async () => {
  const result = exchange(['wrapper']);
  child.stdout.write(replies);
  child.exitCode = 7;
  child.emit('exit', 7, null);
  checkShutdown(3000);
  await expect(result).resolves.toMatchObject({ exitCode: 7 });
});

test.each([true, false])('e2e ends (timeout=%s)', (timeout) => {
  jest.replaceProperty(process, 'argv', ['node', 'e2e-stdio.js', 'test']);
  jest.replaceProperty(process, 'env', { E2E_TIMEOUT_MS: '500' });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.isolateModules(() => require('../../scripts/e2e-stdio'));
  if (!timeout) child.stdout.write(replies);
  checkShutdown(timeout ? 1500 : 1000);
  expect(process.exitCode).toBe(timeout ? 1 : 0);
});
