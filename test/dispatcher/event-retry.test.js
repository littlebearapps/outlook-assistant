/** A PATCH can notify attendees even when the change doesn't stick (#578). */
jest.mock('https');

const { EventEmitter } = require('events');
const https = require('https');
const config = require('../../config');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
const event = {
  id: 'E',
  type: 'singleInstance',
  isOnlineMeeting: true,
  isOrganizer: true,
  attendees: [{ emailAddress: { address: 'ann@example.com' } }],
  '@odata.etag': 'W/"1"',
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.replaceProperty(config, 'USE_TEST_MODE', false);
  jest.spyOn(console, 'error').mockImplementation();
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function run(args, ...writes) {
  const methods = [];
  https.request.mockImplementation((url, { method }, respond) => {
    methods.push(method);
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      const status = method === 'GET' ? 200 : writes.shift() || 200;
      if (typeof status === 'string') {
        req.emit('error', Object.assign(new Error('lost'), { code: status }));
        return;
      }
      const res = new EventEmitter();
      res.statusCode = status;
      res.headers = {};
      respond(res);
      res.emit(
        'data',
        JSON.stringify(
          status === 200 ? { ...event, isOnlineMeeting: !args.body } : {}
        )
      );
      res.emit('end');
    };
    return req;
  });
  const pending = dispatch({
    method: 'tools/call',
    params: { name: 'manage-event', arguments: { eventId: 'E', ...args } },
  });
  await jest.runAllTimersAsync();
  const result = await pending;
  return { ...result, methods, text: result.content[0].text };
}

test.each([504, 503, 500, 408, 'ETIMEDOUT', 'ECONNRESET'])(
  'no repeat or advice to repeat isOnlineMeeting false after %s',
  async (failure) => {
    const result = await run(
      { action: 'update', isOnlineMeeting: false },
      failure
    );
    expect(result.methods).toEqual(['GET', 'PATCH']);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/attendees.*email/i);
    expect(result.text).toMatch(/do not repeat.*Outlook/i);
    expect(result.text).not.toContain('if the change is missing');
  }
);

test('a 429 can be retried, a subsequent 503 cannot', async () => {
  const result = await run({ action: 'update', subject: 'New' }, 429, 503);
  expect(result.methods).toEqual(['GET', 'PATCH', 'PATCH']);
  expect(result.text).toContain('503');
});

test('a versioned body update also stops on a 504', async () => {
  const result = await run({ action: 'update', body: 'New' }, 504);
  expect(result.methods).toEqual(['GET', 'PATCH']);
  expect(result.text).toContain('504');
});

test.each(['cancel', 'decline'])('%s stops on a 504', async (action) => {
  expect((await run({ action }, 504)).methods).toEqual(['GET', 'POST']);
});

test('DELETE retries the same event and can find it already gone', async () => {
  const result = await run({ action: 'delete' }, 504, 404);
  expect(result.methods).toEqual(['GET', 'DELETE', 'DELETE']);
  expect(result.text).toMatch(/may have worked/);
});
