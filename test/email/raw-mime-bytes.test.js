/**
 * Raw messages stay bytes from Graph to disk (#487). Graph's `$value` returns
 * 8-bit text in whatever charset the sender used; decoding it as UTF-8 turned
 * those bytes into U+FFFD in `.eml`, `.mbox` and MIME output. `https` is
 * mocked here, so the whole path is covered.
 */
jest.mock('https');
jest.mock('../../auth');

const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const config = require('../../config');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleExportConversation } = require('../../email/conversations');
const { handleGetMimeContent, decodeMime } = require('../../email/mime');
const { ensureAuthenticated } = require('../../auth');

const latin1 = (text) => Buffer.from(text, 'latin1');
const LATIN1 = latin1(
  'From: Ren\xe9 <r@example.com>\r\nSubject: Caf\xe9\r\n' +
    'Content-Type: text/plain; charset=iso-8859-1\r\n\r\n' +
    'From the caf\xe9: cr\xe8me br\xfbl\xe9e\r\nFrom \xe9t\xe9\r\n'
);
/** Every byte value, in an order that is never valid UTF-8. */
const ANY_BYTES = Buffer.concat([
  latin1('Subject: x\r\n\r\n'),
  Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)),
]);

const EMAIL = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  receivedDateTime: '2026-09-30T00:00:00Z',
  hasAttachments: false,
};

const originalTestMode = config.USE_TEST_MODE;
let outputDir;
let raw;
let rawStatus;
let rawHeaders;

beforeEach(() => {
  jest.clearAllMocks();
  config.USE_TEST_MODE = false;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-raw-bytes-'));
  raw = LATIN1;
  rawStatus = 200;
  rawHeaders = {};
  https.request.mockImplementation((url, _options, callback) => {
    const req = new EventEmitter();
    req.write = jest.fn();
    req.destroy = jest.fn();
    req.end = () =>
      process.nextTick(() => {
        const isRaw = String(url).endsWith('/$value');
        const isList = String(url).includes('conversationId');
        const res = new EventEmitter();
        res.statusCode = isRaw ? rawStatus : 200;
        res.headers = isRaw ? rawHeaders : {};
        callback(res);
        const body = isRaw
          ? raw
          : Buffer.from(JSON.stringify(isList ? { value: [EMAIL] } : EMAIL));
        // One byte at a time across a chunk boundary, as a socket may do.
        res.emit('data', body.subarray(0, 20));
        res.emit('data', body.subarray(20));
        res.emit('end');
      });
    return req;
  });
});

afterEach(() => {
  config.USE_TEST_MODE = originalTestMode;
  console.error.mockRestore();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe.each([
  ['latin-1', LATIN1],
  ['every byte value', ANY_BYTES],
])('%s', (_label, message) => {
  beforeEach(() => {
    raw = message;
  });

  test.each([
    [
      'single eml',
      async () =>
        (await handleExportEmail({ id: 'm1', format: 'eml', outputDir }))._meta
          .filePath,
    ],
    [
      'single eml to a savePath',
      async () =>
        (
          await handleExportEmail({
            id: 'm1',
            format: 'mime',
            savePath: path.join(outputDir, 'x.eml'),
          })
        )._meta.filePath,
    ],
    [
      'batch eml',
      async () =>
        (
          await handleBatchExportEmails({
            emailIds: ['m1'],
            format: 'eml',
            outputDir,
          })
        )._meta.manifest[0].filePath,
    ],
    [
      'conversation eml',
      async () =>
        (
          await handleExportConversation({
            conversationId: 'c1',
            format: 'eml',
            outputDir,
          })
        )._meta.files[0],
    ],
  ])('%s is byte-identical to what Graph sent', async (_kind, run) => {
    const written = fs.readFileSync(await run());
    expect(written.equals(message)).toBe(true);
  });

  test('target=mime base64 is the exact message', async () => {
    const result = await handleGetMimeContent({ id: 'm1', base64: true });
    const encoded = result.content[0].text.split('```')[1].trim();
    expect(Buffer.from(encoded, 'base64').equals(message)).toBe(true);
    expect(result._meta.bytes).toBe(message.length);
  });
});

test('sizes count the bytes received', async () => {
  const single = await handleExportEmail({
    id: 'm1',
    format: 'eml',
    outputDir,
  });
  const thread = await handleExportConversation({
    conversationId: 'c1',
    format: 'eml',
    outputDir,
  });
  expect(single._meta.sizeBytes).toBe(LATIN1.length);
  expect(thread._meta.bytes).toBe(LATIN1.length);
});

test('mbox: only the separator and the From escaping are added', async () => {
  const result = await handleExportConversation({
    conversationId: 'c1',
    format: 'mbox',
    outputDir,
  });
  const written = fs.readFileSync(result._meta.files[0]);

  const lineEnd = written.indexOf('\n') + 1;
  expect(written.subarray(0, lineEnd).toString()).toMatch(
    /^From sam@example\.com Wed, 30 Sep 2026 .*\n$/
  );
  const expected = latin1(
    LATIN1.toString('latin1').replaceAll('\r\nFrom ', '\r\n>From ')
  );
  expect(
    written
      .subarray(lineEnd)
      .equals(Buffer.concat([expected, Buffer.from('\n\n')]))
  ).toBe(true);
  expect(result._meta.bytes).toBe(written.length);
});

describe('target=mime shown as text', () => {
  test('uses the charset the message declares', async () => {
    const result = await handleGetMimeContent({ id: 'm1' });
    const text = result.content[0].text;

    expect(text).toContain('cr\u00e8me br\u00fbl\u00e9e');
    expect(text).toContain('**Subject**: Caf\u00e9');
    expect(text).not.toContain('\ufffd');
    expect(text).toContain('`base64: true`');
    expect(result._meta.bytes).toBe(LATIN1.length);
  });

  test('a UTF-8 message is shown as it is, with no note', async () => {
    raw = Buffer.from('Subject: Caf\u00e9 \u5831\r\n\r\nbody\r\n');
    const text = (await handleGetMimeContent({ id: 'm1' })).content[0].text;

    expect(text).toContain('**Subject**: Caf\u00e9 \u5831');
    expect(text).not.toContain('base64: true');
  });

  test.each([{}, { headersOnly: true }, { headersOnly: true, maxSize: 9 }])(
    'any bytes at all are shown without an error (%j)',
    async (args) => {
      raw = ANY_BYTES;
      const result = await handleGetMimeContent({ id: 'm1', ...args });
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Subject');
    }
  );

  test('an empty message is an error, not an empty result', async () => {
    raw = Buffer.alloc(0);
    expect((await handleGetMimeContent({ id: 'm1' })).isError).toBe(true);
  });

  test('error bodies are still read as text and never shown', async () => {
    rawStatus = 404;
    raw = Buffer.from(
      '{"error":{"code":"ErrorItemNotFound","message":"SECRET"}}'
    );
    const text = (await handleGetMimeContent({ id: 'm1' })).content[0].text;

    expect(text).toContain('404 ErrorItemNotFound');
    expect(text).not.toContain('SECRET');
  });
});

describe('decodeMime', () => {
  const part = (charset, bytes) =>
    Buffer.concat([
      latin1(
        `--b\r\nContent-Type: text/plain;\r\n charset="${charset}"\r\n\r\n`
      ),
      bytes,
      latin1('\r\n'),
    ]);

  test('each part uses its own charset', () => {
    const text = decodeMime(
      Buffer.concat([
        part('utf-8', Buffer.from('\u5831\u544a')),
        part('Shift_JIS', Buffer.from([0x93, 0xfa, 0x96, 0x7b])),
        part('koi8-r', Buffer.from([0xc4, 0xc1])),
      ])
    );
    expect(text).toContain('\u5831\u544a');
    expect(text).toContain('\u65e5\u672c');
    expect(text).toContain('\u0434\u0430');
  });

  test.each(['', 'charset=no-such-charset\r\n', 'charset=utf-16\r\n'])(
    'falls back to windows-1252 (%j)',
    (head) => {
      expect(decodeMime(latin1(`${head}\r\ncaf\xe9 \x80`))).toContain(
        'caf\u00e9 \u20ac'
      );
    }
  );

  // Node 20's own decoder reads 0x80 to 0x9F as control characters.
  test.each(['windows-1252', 'iso-8859-1', 'us-ascii'])(
    '%s text keeps its euro sign and curly quotes',
    (charset) => {
      const text = decodeMime(part(charset, latin1('\x93\x80 5\x94 \x81')));
      expect(text).toContain('\u201c\u20ac 5\u201d \u0081');
    }
  );
});

describe('a refused raw download keeps what Graph said about it (#491)', () => {
  const RUNS = [
    [
      'message',
      () => handleExportEmail({ id: 'm1', format: 'eml', outputDir }),
    ],
    [
      'messages',
      () =>
        handleBatchExportEmails({ emailIds: ['m1'], format: 'eml', outputDir }),
    ],
    ...['eml', 'mbox'].map((format) => [
      `conversation ${format}`,
      () =>
        handleExportConversation({ conversationId: 'c1', format, outputDir }),
    ]),
    ['read-email mime', () => handleGetMimeContent({ id: 'm1' })],
  ];
  const refuse = (status, code, headers = {}) => {
    rawStatus = status;
    rawHeaders = headers;
    raw = Buffer.from(
      JSON.stringify({ error: { code, message: 'SECRET RESPONSE BODY' } })
    );
  };

  test.each(RUNS)(
    '%s: a long throttle gives the real wait',
    async (_l, run) => {
      refuse(429, 'TooManyRequests', { 'retry-after': '600' });
      const result = await run();

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('429 TooManyRequests');
      expect(result.content[0].text).toContain('600 seconds');
      expect(result.content[0].text).not.toContain('wait a minute');
      expect(result.content[0].text).not.toContain('SECRET');
    }
  );

  test.each(RUNS)("%s: Graph's code is shown", async (_l, run) => {
    refuse(404, 'ErrorItemNotFound');
    const result = await run();

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('404 ErrorItemNotFound');
    expect(result.content[0].text).not.toContain('SECRET');
  });
});

describe('headersOnly and the "not UTF-8" note (#487)', () => {
  const NOTE = 'is not UTF-8';
  const headersOf = async (message) => {
    raw = message;
    const result = await handleGetMimeContent({ id: 'm1', headersOnly: true });
    return result.content[0].text;
  };

  test('is not shown when only the body is in another charset', async () => {
    const text = await headersOf(
      latin1('Subject: Cafe\r\nFrom: a@example.com\r\n\r\ncaf\xe9')
    );
    expect(text).toContain('Subject: Cafe');
    expect(text).not.toContain(NOTE);
  });

  test('is shown when the headers are', async () => {
    expect(await headersOf(LATIN1)).toContain(NOTE);
  });
});
