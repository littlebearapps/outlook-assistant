/** Header names ignore case, but the delivery chain keeps every hop (#561). */
jest.mock('../../utils/graph-api');

const { tokenStorage } = require('../../auth');
const { parseMimeHeaders } = require('../../email/mime');
const graph = require('../../utils/graph-api');
const { linesLike, run } = require('../helpers/received-text');

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

const important = [
  { name: 'message-id', value: 'first' },
  { name: 'authentication-results', value: 'pass' },
  { name: 'Message-Id', value: 'second' },
  { name: 'Content-type', value: 'text/plain' },
  { name: 'Mime-Version', value: '1.0' },
  { name: 'received', value: 'last hop' },
  { name: 'Received', value: 'middle hop' },
  { name: 'received', value: 'first hop' },
];
const other = { name: 'X-Disclaimer', value: 'notice' };
const read = (args, headers = [other, ...important]) => {
  graph.callGraphAPI.mockResolvedValue({
    id: 'm',
    internetMessageHeaders: headers,
  });
  return run('read-email', { id: 'm', headersMode: true, ...args });
};
const line = ({ name, value }) => `- \`${name}\`: \`${value}\``;

test.each([false, true])(
  'key headers with importantOnly=%s',
  async (importantOnly) => {
    const { text, meta } = await read({ importantOnly });
    const expected = ['## Key Headers', ...important.map(line)];
    if (!importantOnly) expected.push('## All Other Headers', line(other));
    expect(linesLike(text, /^(## |- )/)).toEqual(expected);
    expect(meta.headerCount).toBe(9);
    expect(meta.displayedHeaders).toBe(importantOnly ? 8 : 9);
    if (importantOnly) expect(text).toContain('showing 8 important headers');
  }
);

test('raw uses the same importantOnly filter and counts each header', async () => {
  const { text, meta } = await read({ importantOnly: true, raw: true });
  expect(JSON.parse(text).headers).toEqual(important);
  expect(meta.headerCount).toBe(important.length);
});

test('groupByType matches whole name parts and keeps the Received order', async () => {
  const groups = {
    Threading: ['message-id', 'Message-Id', 'in-reply-to', 'REFERENCES'],
    Authentication: [
      'authentication-results',
      'DKIM-SIGNATURE',
      'Received-Spf',
      'arc-authentication-results',
    ],
    Delivery: ['received', 'Received', 'received', 'x-ms-exchange-Transport'],
    'Spam/Security': [
      'X-MS-Exchange-Organization-Scl',
      'x-microsoft-antispam',
      'x-spam-status',
    ],
    Content: ['Content-type', 'Mime-Version', 'CONTENT-TRANSFER-ENCODING'],
    Other: [
      'X-Disclaimer',
      'X-NotAntispam',
      'X-MS-Exchanges',
      'Message-ID-Extra',
    ],
  };
  const headers = [];
  const expected = [];
  for (const [group, names] of Object.entries(groups)) {
    const items = names.map((name, i) => ({ name, value: String(i) }));
    headers.push(...items);
    expected.push(`### ${group}`, ...items.map(line));
  }
  const { text, meta } = await read({ groupByType: true }, headers);
  expect(linesLike(text, /^(### |- )/)).toEqual(expected);
  expect(meta.headerCount).toBe(headers.length);
  expect(meta.displayedHeaders).toBe(headers.length);
});

const mime = [
  'sUbJeCt: Team',
  ' meeting',
  'FROM: Sam <sam@example.org>',
  'content-TYPE: text/plain; charset=UTF-8',
  'message-id: <M@example.org>',
  'received: one',
  'Received: two',
  'received: three',
].join('\r\n');

test.each([false, true])(
  'MIME summary with headersOnly=%s',
  async (headersOnly) => {
    graph.callGraphAPIRaw.mockResolvedValue(Buffer.from(`${mime}\r\n\r\nBody`));
    const { text } = await run('export', {
      id: 'm',
      target: 'mime',
      headersOnly,
    });
    expect(text).toContain('**Subject**: Team meeting');
    expect(text).toContain('**From**: Sam <sam@example.org>');
    expect(text).toContain('**Content-Type**: text/plain\n');
    expect(text).toContain(mime);
  }
);

test('MIME metadata keeps the full content type and Message-ID', async () => {
  graph.callGraphAPIRaw.mockResolvedValue(Buffer.from(`${mime}\r\n\r\nBody`));
  const { meta } = await run('export', { id: 'm', target: 'mime' });
  expect(meta).toMatchObject({
    contentType: 'text/plain; charset=UTF-8',
    messageId: '<M@example.org>',
  });
});

test('object property names are ordinary MIME headers', async () => {
  const raw = '__proto__: one\r\nconstructor: two\r\n\r\nBody';
  graph.callGraphAPIRaw.mockResolvedValue(Buffer.from(raw));
  const { text, meta } = await run('export', { id: 'm', target: 'mime' });
  expect(text).toContain(raw);
  expect(text).not.toMatch(/\*\*(Subject|From|Content-Type)\*\*/);
  expect(meta.contentType).toBe('unknown');
  expect(meta.messageId).toBeNull();
  const { headers } = parseMimeHeaders(raw);
  expect(headers.__proto__).toBe('one');
  expect(headers.constructor).toBe('two');
});
