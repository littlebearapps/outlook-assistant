/**
 * Text a sender controls can't close the code span or block it is shown in
 * (#500): `read-email` headersMode, Message-IDs, raw MIME and file names.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleGetEmailHeaders } = require('../../email/headers');
const { handleGetMimeContent } = require('../../email/mime');
const { handleExportEmail } = require('../../email/export');
const { handleExportConversation } = require('../../email/conversations');
const { formatEmailContent } = require('../../utils/response-formatter');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { readCodeSpan } = require('../helpers/markdown-cells');

const AWKWARD = [
  'a `b` c',
  '```',
  '``` x `` y ` z',
  'end`',
  '** [x](http://x) `',
  'a\\` | b',
];

/** The text in the fenced block after `heading`, as a renderer reads it. */
function fencedAfter(text, heading) {
  const lines = text.slice(text.indexOf(heading)).split('\n');
  const open = lines.findIndex((line) => /^`{3,}$/.test(line));
  const close = lines.findIndex(
    (line, i) =>
      i > open &&
      /^ {0,3}`{3,}\s*$/.test(line) &&
      line.trim().length >= lines[open].length
  );
  return {
    inside: lines.slice(open + 1, close).join('\n'),
    after: lines.slice(close + 1).join('\n'),
  };
}

const shownIn = (text, before) => {
  const line = text.split('\n').find((l) => l.startsWith(before));
  return readCodeSpan(line.slice(before.length));
};

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
});

afterEach(() => {
  console.error.mockRestore();
});

describe('read-email headersMode', () => {
  const headersOf = async (headers, args = {}) => {
    callGraphAPI.mockResolvedValue({
      id: 'm1',
      subject: 'Hi',
      internetMessageId: '<1`2@x>',
      conversationId: 'c1',
      internetMessageHeaders: headers,
    });
    const result = await handleGetEmailHeaders({ id: 'm1', ...args });
    expect(result.isError).toBeUndefined();
    return result.content[0].text;
  };

  /** Every header line, read as a renderer reads it. */
  const listed = (text) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => {
        const name = readCodeSpan(line.slice(2));
        const value = readCodeSpan(name.rest.slice(2));
        expect(value.rest).toBe('');
        return [name.shown, value.shown];
      });

  test.each(AWKWARD)('%j is shown in full in every layout', async (odd) => {
    const headers = [
      { name: 'X-Mailer', value: odd },
      { name: 'Received', value: odd },
      { name: odd, value: 'v' },
    ];
    const all = [
      ['X-Mailer', odd],
      ['Received', odd],
      [odd, 'v'],
    ];
    const plain = listed(await headersOf(headers));
    expect(plain).toEqual(all);
    const grouped = listed(await headersOf(headers, { groupByType: true }));
    expect(grouped).toHaveLength(3);
    expect(grouped).toEqual(expect.arrayContaining(all));
    expect(listed(await headersOf(headers, { importantOnly: true }))).toEqual(
      all.slice(0, 2)
    );
  });

  test.each([{}, { groupByType: true }])(
    'a line break cannot start a new line (%j)',
    async (args) => {
      const text = await headersOf(
        [
          { name: 'X-Mailer', value: 'a\r\n```\n# Forged' },
          { name: 'X-B\n# Forged', value: 'b\n- `X`: `y`' },
        ],
        args
      );
      expect(text).not.toMatch(/^# Forged/m);
      expect(listed(text)).toEqual([
        ['X-Mailer', 'a ``` # Forged'],
        ['X-B # Forged', 'b - `X`: `y`'],
      ]);
    }
  );

  test('long values are still cut, and empty ones say so', async () => {
    const text = await headersOf([
      { name: 'X-Mailer', value: 'k'.repeat(400) },
      { name: 'X-Other', value: 'o'.repeat(400) },
      { name: 'X-Empty', value: null },
    ]);
    expect(text).toContain(`- \`X-Mailer\`: \`${'k'.repeat(297)}...\``);
    expect(text).toContain(`- \`X-Other\`: \`${'o'.repeat(197)}...\``);
    expect(text).toContain('- `X-Empty`: (empty)');
  });

  test('the Message-ID line keeps a backtick', async () => {
    const text = await headersOf([{ name: 'X-A', value: 'b' }]);
    expect(shownIn(text, '**Message-ID**: ')).toEqual({
      shown: '<1`2@x>',
      rest: '',
    });
  });

  test('raw JSON is exact', async () => {
    const headers = AWKWARD.map((value) => ({ name: value, value }));
    headers.push({ name: 'X', value: 'a\r\n b' });
    const raw = JSON.parse(await headersOf(headers, { raw: true }));
    expect(raw.headers).toEqual(headers);
    expect(raw.internetMessageId).toBe('<1`2@x>');
  });
});

test('the Message-ID of an email read in full keeps a backtick', () => {
  const text = formatEmailContent(
    { id: 'm1', internetMessageId: '<1`2@x>' },
    'full'
  );
  expect(shownIn(text, '**Message-ID:** ').shown).toBe('<1`2@x>');
});

describe('raw MIME', () => {
  const HEAD = 'Subject: Hi\r\nX-A: b\r\n ```\r\n````';
  const MIME = `${HEAD}\r\n\r\nbody\r\n\`\`\`\r\n# Forged\r\n`;

  test.each([
    ['whole', {}, '## Raw MIME Content', MIME],
    ['headers', { headersOnly: true }, '## Raw MIME Content', HEAD],
    ['headers preview', { maxSize: 10 }, '## MIME Headers Preview', HEAD],
    [
      'cut headers',
      { maxSize: 45, headersOnly: true },
      '## MIME Headers',
      HEAD,
    ],
  ])('%s: backticks cannot close the block', async (_l, args, at, want) => {
    callGraphAPIRaw.mockResolvedValue(Buffer.from(MIME));
    const { text } = (await handleGetMimeContent({ id: 'm1', ...args }))
      .content[0];
    const { inside, after } = fencedAfter(text, at);
    expect(inside.trim()).toBe(want.trim());
    expect(after).toBe('');
  });
});

describe('file names in export results', () => {
  let outputDir;

  beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-backtick-'));
    const message = {
      id: 'm1',
      subject: 'a `b` c',
      from: { emailAddress: { name: 'S`am', address: 's@x.com' } },
      receivedDateTime: '2026-09-30T00:00:00Z',
      body: { contentType: 'text', content: 'hi' },
      hasAttachments: true,
    };
    const attachment = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: 'a1',
      name: 'x ``y`.txt',
      size: 5,
      contentBytes: Buffer.from('hello').toString('base64'),
    };
    callGraphAPI.mockImplementation(async (_t, _m, endpoint) => {
      if (endpoint.endsWith('/attachments')) return { value: [attachment] };
      if (endpoint.includes('/attachments/')) return attachment;
      if (endpoint.endsWith('/messages')) return { value: [message] };
      return message;
    });
  });

  afterEach(() => {
    fs.rmSync(outputDir, { recursive: true, force: true });
  });

  const namesListed = (text) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('- `'))
      .map((line) => readCodeSpan(line.slice(2)).shown);

  test('one message', async () => {
    const result = await handleExportEmail({
      id: 'm1',
      outputDir,
      includeAttachments: true,
    });
    // The name on disk, tag included (#563)
    const onDisk = fs.readdirSync(outputDir).filter((f) => f.endsWith('.txt'));
    expect(onDisk).toEqual([
      expect.stringMatching(/^[0-9a-f]{8}_x ``y`\.txt$/),
    ]);
    expect(namesListed(result.content[0].text)).toEqual(onDisk);
  });

  test('a conversation', async () => {
    const result = await handleExportConversation({
      conversationId: 'c1',
      format: 'markdown',
      outputDir,
      includeAttachments: true,
    });
    const names = namesListed(result.content[0].text);
    expect(names.length).toBeGreaterThan(1);
    const written = fs.readdirSync(outputDir, { recursive: true });
    for (const name of names) {
      expect(written.map((f) => path.basename(f))).toContain(name);
    }
  });
});
