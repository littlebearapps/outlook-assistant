/** Raw exports through the dispatcher and the real download checks (#560). */
const { expectLinear } = require('../helpers/linear-time');

jest.mock('https');

const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { msg } = require('../helpers/fake-graph');

const dispatch = createRequestHandler(TOOLS);
const run = (args) =>
  dispatch({
    method: 'tools/call',
    id: 1,
    params: { name: 'export', arguments: args },
  });
const mime = (args) => run({ target: 'mime', id: 'm', ...args });
const ids = Array.from({ length: 10 }, (_, i) => `empty${i}`);
const good = Buffer.from('Subject: saved\r\n\r\nbody');
let scratch;
let outputDir;
let messages;
let raw;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.replaceProperty(config, 'USE_TEST_MODE', false);
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-560-'));
  outputDir = path.join(scratch, 'new');
  messages = ids;
  raw = Buffer.alloc(0);
  https.request.mockImplementation((url, _options, callback) => {
    const req = new EventEmitter();
    req.end = () => {
      const [, key] = new URL(url).pathname.split('/messages/');
      const id = key?.split('/')[0];
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      callback(res);
      if (url.endsWith('/$value')) {
        res.emit('data', id === 'good' ? good : raw);
      } else {
        const data = id
          ? msg({ id })
          : { value: messages.map((messageId) => msg({ id: messageId })) };
        res.emit('data', Buffer.from(JSON.stringify(data)));
      }
      res.emit('end');
    };
    return req;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('inline MIME reports an empty download once with a next step', async () => {
  const result = await mime();
  expect(result.isError).toBe(true);
  expect(result.content[0].text).not.toContain('search-emails');
  expect(result.content[0].text.match(/empty message/gi)).toHaveLength(1);
  expect(result.content[0].text).toMatch(/Next step: Retry.*open .*Outlook/i);
});

test.each(['mime', 'eml'])(
  'empty %s cannot replace an archive',
  async (format) => {
    const savePath = path.join(scratch, 'old.eml');
    const old = Buffer.from([0xff, 0x00, 0x80]);
    fs.writeFileSync(savePath, old);
    const result = await run({
      target: 'message',
      id: 'm',
      format,
      savePath,
      overwrite: true,
    });
    expect(fs.readFileSync(savePath)).toEqual(old);
    expect(fs.readdirSync(scratch)).toEqual(['old.eml']);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/empty.*\n+Next step:/i);
  }
);

test('empty message leaves no new savePath or parent', async () => {
  const result = await run({
    target: 'message',
    id: 'm',
    format: 'eml',
    savePath: path.join(outputDir, 'm.eml'),
  });
  expect(result.isError).toBe(true);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

describe.each([
  ['messages', 'mime'],
  ['messages', 'eml'],
  ['conversation', 'eml'],
  ['conversation', 'mbox'],
])('%s as %s', (target, format) => {
  const save = () =>
    run({
      target,
      format,
      outputDir,
      ...(target === 'messages'
        ? { emailIds: messages }
        : { conversationId: 'c' }),
    });

  test('all empty leaves no file or folder', async () => {
    const result = await save();
    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({ successful: 0, failed: ids.length });
    expect(result._meta.failures.map((f) => f.emailId)).toEqual(ids);
    expect(result.content[0].text).toMatch(/Next step: Retry.*open .*Outlook/i);
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  test('ten empty downloads do not stop the eleventh', async () => {
    messages = [...ids, 'good'];
    const result = await save();
    const meta = result._meta;
    expect(result.isError).toBeUndefined();
    expect(meta).toMatchObject({ successful: 1, failed: 10 });
    expect(meta.failures.map((f) => f.emailId)).toEqual(ids);
    expect(result.content[0].text).toMatch(/Not Exported|Failed Exports/);
    expect(result.content[0].text).toMatch(/empty9.*empty/i);
    const files = meta.files || meta.manifest.map((m) => m.filePath);
    expect(files).toHaveLength(1);
    const bytes = fs.readFileSync(files[0]);
    if (format === 'mbox') {
      expect(bytes.toString().match(/^From /gm)).toHaveLength(1);
      expect(bytes.includes(good)).toBe(true);
    } else {
      expect(bytes).toEqual(good);
    }
  });
});

test.each([0, 40, 13])(
  'base64 of exactly the header bytes, maxSize %i',
  async (maxSize) => {
    const headers = Buffer.from('Subject: Caf\xe9\r\nX-Test: yes', 'latin1');
    raw = Buffer.concat([headers, Buffer.from(`\r\n\r\n${'body'.repeat(20)}`)]);
    const result = await mime({ base64: true, headersOnly: true, maxSize });
    const [before, block, after] = result.content[0].text.split('```');
    const expected = headers.subarray(0, maxSize || headers.length);
    expect(block.trim()).toBe(expected.toString('base64'));
    expect(before).toContain('Base64 Encoded Content');
    expect(result._meta).toMatchObject({
      format: 'base64',
      headersOnly: true,
      lines: 4,
    });
    if (expected.length < headers.length) {
      expect(after).toContain('headers cut at maxSize 13 bytes');
    } else expect(after).not.toContain('headers cut');
  }
);

test('bare LF separates headers from the body', async () => {
  const headers = 'Subject: Hello\nFrom: Alice';
  raw = Buffer.from(`${headers}\n\nbody\r\n\r\nmore\n`);
  const result = await mime({ headersOnly: true });
  expect(result.content[0].text.split('```')[1].trim()).toBe(headers);
  expect(result.content[0].text).toContain('**Subject**: Hello');
  expect(result._meta.lines).toBe(7);
});

test('over the limit a later charset still applies to an 8-bit header', async () => {
  raw = Buffer.from(
    'Subject: \xc4\xc1\r\nContent-Type: text/plain; charset=koi8-r\r\n\r\nbody',
    'latin1'
  );
  const result = await mime({ headersOnly: true, maxSize: 13 });
  expect(result.content[0].text).toContain('Subject: да');
  expect(result._meta.format).toBe('raw');
});

test('a cut inside a multi-byte character drops only that character', async () => {
  raw = Buffer.concat([
    Buffer.from('Subject: '),
    Buffer.from('81308b3881308b38', 'hex'),
    Buffer.from('\r\nContent-Type: text/plain; charset=gb18030\r\n\r\nbody'),
  ]);
  const result = await mime({ headersOnly: true, maxSize: 14 });
  expect(result.content[0].text).toContain('Subject: \u0100');
  expect(result.content[0].text).not.toContain('\uFFFD');
});

test('a real replacement character at the cut stays', async () => {
  for (const rest of ['more', 'a\u{1F600}']) {
    raw = Buffer.from(`Subject: \uFFFD${rest}\r\n\r\nbody`);
    const result = await mime({ headersOnly: true, maxSize: 12 });
    expect(result.content[0].text).toContain('Subject: \uFFFD');
  }
});

test('refuses 30 MB of short Latin-1 lines in linear time', async () => {
  const line = Buffer.from('ééé\n', 'latin1');
  const bytes = 30 * 1024 * 1024;
  const result = await expectLinear(
    (n) =>
      Buffer.concat([
        Buffer.from('Subject: Hi\r\n\r\n'),
        Buffer.alloc(n, line),
      ]),
    bytes,
    (message) => {
      raw = message;
      return mime({ maxSize: 100 });
    }
  );
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Subject: Hi');
  expect(result._meta.lines).toBe(3 + bytes / line.length);
});

test('a late body charset cannot change the refused message preview', async () => {
  raw = Buffer.from(
    `Subject: Caf\xe9\r\n\r\n${'x'.repeat(1024 * 1024)}\ncharset=koi8-r`,
    'latin1'
  );
  const result = await mime({ maxSize: 100 });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Subject: Café');
});

test.each(['', '\r\n\r\nbody'])(
  'a huge header, ending %j, stays bounded',
  async (ending) => {
    raw = Buffer.from(`Subject: ${'é'.repeat(1024 * 1024)}${ending}`, 'latin1');
    const result = await mime({ maxSize: 100 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text.length).toBeLessThan(2500);
    expect(result.content[0].text.includes('Subject:')).toBe(Boolean(ending));
  }
);
