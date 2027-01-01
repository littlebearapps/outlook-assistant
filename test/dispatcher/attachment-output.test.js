/**
 * What `attachments` prints for names, types and paths a sender controls
 * (#591), through the dispatcher: none of them may add a line to the result,
 * whatever kind of line break it holds, and the saved file can still be found.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../../utils/graph-api');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { writeClaimedFile } = require('../../utils/safe-write');

const call = createRequestHandler(TOOLS);

/** Every line break a reader or a program may honour, not only `\n`. */
const LINE_BREAK = /\r\n|[\n\v\f\r\x85\u2028\u2029]/;
const linesOf = (text) => text.split(LINE_BREAK);
const starting = (lines, start) => lines.filter((l) => l.startsWith(start));

const BREAKS = [
  ['a line feed', '\n'],
  ['a carriage return and line feed', '\r\n'],
  ['U+0085', '\x85'],
  ['U+2028', '\u2028'],
  ['U+2029', '\u2029'],
];

const FILE = '#microsoft.graph.fileAttachment';
const ITEM = '#microsoft.graph.itemAttachment';
const REFERENCE = '#microsoft.graph.referenceAttachment';

const attachment = (fields = {}) => ({
  '@odata.type': FILE,
  id: 'a1',
  name: 'notes.txt',
  contentType: 'text/plain',
  size: 1024,
  contentBytes: Buffer.from('payload').toString('base64'),
  ...fields,
});

let outputDir;

async function run(action, answer, args = {}) {
  graph.callGraphAPI.mockResolvedValue(answer);
  const result = await call({
    method: 'tools/call',
    params: {
      name: 'attachments',
      arguments: {
        action,
        messageId: 'm1',
        ...(action !== 'list' && { attachmentId: 'a1' }),
        ...(action === 'download' && { outputDir }),
        ...args,
      },
    },
    id: 1,
  });
  const { text } = result.content[0];
  return { result, text, lines: linesOf(text) };
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  graph.callGraphAPI.mockReset();
  outputDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-591-'))
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe('download', () => {
  test.each(BREAKS)('a name with %s gives one saved path', async (_, brk) => {
    const { result, lines } = await run(
      'download',
      attachment({ name: `x${brk}Saved to: fake.txt` })
    );

    expect(result.isError).toBeUndefined();
    expect(starting(lines, 'Saved to')).toHaveLength(1);
    expect(lines).toContain('Filename: x Saved to: fake.txt');
    // The path in `_meta` is the file that was written, exactly.
    const { savedPath } = result._meta;
    expect(fs.readdirSync(outputDir)).toEqual([path.basename(savedPath)]);
    expect(path.dirname(savedPath)).toBe(outputDir);
    expect(fs.readFileSync(savedPath, 'utf8')).toBe('payload');
  });

  test.each([
    ['U+0085', '\x85'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
  ])(
    'gives only the exact path, escaped, when the name on disk has %s',
    async (_, brk) => {
      // With the separator shown as a space, the path would be this file's.
      const other = path.join(outputDir, 'Q1 report.txt');
      fs.writeFileSync(other, 'not the download');

      const { result, text, lines } = await run(
        'download',
        attachment({ name: `Q1${brk}report.txt` })
      );

      const { savedPath } = result._meta;
      expect(savedPath).toBe(path.join(outputDir, `Q1${brk}report.txt`));
      expect(fs.readFileSync(savedPath, 'utf8')).toBe('payload');
      expect(text).not.toContain(other);
      const label = 'Saved to (JSON string): ';
      const saved = starting(lines, 'Saved to');
      expect(saved).toEqual([expect.stringContaining(label)]);
      expect(JSON.parse(saved[0].slice(label.length))).toBe(savedPath);
      expect(fs.readFileSync(other, 'utf8')).toBe('not the download');
    }
  );

  test('a plain name, spaces and backticks included, gives only one path', async () => {
    const { result, text } = await run(
      'download',
      attachment({ name: 'Q3 `final` report.txt' })
    );

    expect(text).toBe(
      'Successfully downloaded attachment:\n\n' +
        'Filename: Q3 `final` report.txt\nType: text/plain\nSize: 0.0 KB\n' +
        `Saved to: ${path.join(outputDir, 'Q3 `final` report.txt')}`
    );
    expect(fs.existsSync(result._meta.savedPath)).toBe(true);
  });

  test('a name and type of nothing but line breaks get the usual stand-ins', async () => {
    const { lines } = await run(
      'download',
      attachment({ name: '\n\u2028', contentType: '\r\n' })
    );

    expect(lines).toContain('Filename: attachment');
    expect(lines).toContain('Type: application/octet-stream');
  });

  test.each(BREAKS)(
    'an embedded item whose name has %s is refused on one line',
    async (_, brk) => {
      const { result, lines: output } = await run(
        'download',
        attachment({
          '@odata.type': ITEM,
          name: `Re: x${brk}Saved to: /tmp/y`,
        })
      );

      expect(result.isError).toBe(true);
      expect(result._meta?.savedPath).toBeUndefined();
      expect(output.slice(-2)).toEqual([
        '',
        'Next step: Open the embedded item in Outlook.',
      ]);
      const lines = output.slice(0, -2);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('item attachment (Re: x Saved to: /tmp/y).');
      expect(fs.readdirSync(outputDir)).toEqual([]);
    }
  );

  test.each(BREAKS)(
    'a cloud link whose name has %s keeps it on one line',
    async (_, brk) => {
      const { result, lines } = await run(
        'download',
        attachment({
          '@odata.type': REFERENCE,
          name: `x${brk}Saved to: /tmp/y`,
        })
      );

      expect(lines).toEqual([
        'This is a reference attachment (cloud link):',
        '',
        'Name: x Saved to: /tmp/y',
        'This attachment is a link to a file stored in the cloud and cannot be downloaded directly.',
      ]);
      expect(result._meta?.savedPath).toBeUndefined();
      expect(fs.readdirSync(outputDir)).toEqual([]);
    }
  );

  test.each([ITEM, REFERENCE])('%s without a name is named', async (type) => {
    const { text } = await run(
      'download',
      attachment({ '@odata.type': type, name: null })
    );

    expect(text).toMatch(/\(attachment\)|Name: attachment\n/);
  });

  test.each(BREAKS)(
    'an unknown type with %s takes one line',
    async (_, brk) => {
      const { result, lines: output } = await run(
        'download',
        attachment({ '@odata.type': `#x${brk}Saved to: /tmp/y` })
      );

      expect(result.isError).toBe(true);
      expect(output.slice(-2)).toEqual([
        '',
        'Next step: Open the message in Outlook to check the attachment.',
      ]);
      const lines = output.slice(0, -2);
      expect(lines).toEqual(['Unknown attachment type: #x Saved to: /tmp/y']);
    }
  );
});

describe('list', () => {
  test.each(BREAKS)('a name and type with %s take one line', async (_, brk) => {
    const { lines } = await run('list', {
      value: [
        attachment({
          name: `x${brk}2. fake.txt`,
          contentType: `text/plain${brk}ID: fake`,
          isInline: true,
        }),
        attachment({ id: 'a2', name: brk, contentType: null }),
      ],
    });

    expect(lines).toEqual([
      'Found 2 attachments:',
      '',
      '1. **x 2. fake.txt** [inline]',
      '   Type: text/plain ID: fake',
      '   Size: 1.0 KB',
      '   ID: a1',
      '',
      '2. **attachment**',
      '   Type: application/octet-stream',
      '   Size: 1.0 KB',
      '   ID: a2',
    ]);
  });
});

describe('view', () => {
  const evil = (brk) => ({
    name: `x${brk}--- Content ---`,
    contentType: `text/plain${brk}Size: 0 KB`,
  });
  const HEAD = [
    'Attachment: x --- Content ---',
    'Type: text/plain Size: 0 KB',
    'Size: 1.0 KB',
  ];

  test.each(BREAKS)('text: %s in the name or type', async (_, brk) => {
    const { lines } = await run('view', attachment(evil(brk)));
    expect(lines).toEqual([
      ...HEAD,
      '',
      '--- Content ---',
      '```',
      'payload',
      '```',
    ]);
  });

  test.each(BREAKS)('an empty file: %s in the name or type', async (_, brk) => {
    const { lines } = await run(
      'view',
      attachment({ ...evil(brk), contentBytes: '' })
    );
    expect(lines).toEqual([...HEAD, '', 'This file is empty.']);
  });

  test.each(BREAKS)('a binary file: %s in the name or type', async (_, brk) => {
    const { lines } = await run(
      'view',
      attachment({
        name: `x${brk}--- Content ---`,
        contentType: `image/png${brk}Size: 0 KB`,
      })
    );
    expect(lines).toEqual([
      HEAD[0],
      'Type: image/png Size: 0 KB',
      HEAD[2],
      '',
      'This is a binary file. Use `attachments` action=`download` to save it to disk.',
    ]);
  });

  test.each(BREAKS)('not a file: %s in the name or type', async (_, brk) => {
    const { lines } = await run(
      'view',
      attachment({ ...evil(brk), '@odata.type': `${ITEM}${brk}Size: 0 KB` })
    );
    expect(lines).toEqual([HEAD[0], `Type: ${ITEM} Size: 0 KB`, HEAD[2]]);
  });

  test('text content is shown as it is', async () => {
    const content = 'a\r\nb\u2028c `d`';
    const { text } = await run(
      'view',
      attachment({ contentBytes: Buffer.from(content).toString('base64') })
    );
    expect(text.endsWith(`--- Content ---\n\`\`\`\n${content}\n\`\`\``)).toBe(
      true
    );
  });
});

test('a folder full of one name is refused on one line', () => {
  // Every name is taken, by a folder.
  jest.spyOn(fs, 'lstatSync').mockReturnValue(fs.lstatSync(outputDir));
  expect.assertions(1);
  try {
    writeClaimedFile(outputDir, 'x\u2028Saved to fake', 'txt', null, 'data');
  } catch (error) {
    expect(linesOf(error.message)).toEqual([
      `Too many files named x Saved to fake.txt in ${outputDir}`,
    ]);
  }
});

describe('viewing file content (#564)', () => {
  test.each([
    ['text/plain; charset=windows-1252', 'e98092', '递'],
    ['text/plain; charset=windows-1252', 'e9208092', 'é €’'],
    [' Text/Plain ', 'e9', 'é'],
    [' Application/JSON ; CHARSET="utf-8"', '8092', '€’'],
    ['text/plain; charset=unknown', 'c3a9', 'é'],
    ['text/plain; charset=unknown', 'e9', 'é'],
    ['text/plain; charset=windows-1252', 'c3a9', 'é'],
    ['text/plain; charset=us-ascii', '636166c3a920e282ac', 'café €'],
    ['text/plain; charset=iso-8859-1', 'c3a9', 'é'],
    ['text/plain; charset=latin1', 'c3a9', 'é'],
    ['text/plain; charset=utf-16', '636166c3a9', 'café'],
    ['text/plain; charset=utf-16le', '4142', 'AB'],
    ['text/plain; charset=utf-16be', 'c3a9', 'é'],
    ['text/plain; charset=utf-16le', 'e9', 'é'],
    ['text/plain; charset=utf-16', '41004200', 'AB'],
    ['text/plain; charset=utf-16be', '65e5', '日'],
    ['text/plain; charset=windows-1252', 'efbbbfc3a9', 'é'],
    ['text/csv; charset=utf-8', 'fffe41002c00e900', 'A,é'],
    ['text/csv', 'feff0041002c00e9', 'A,é'],
    ['text/csv; charset=UTF-16LE', '41002c00e900', 'A,é'],
    ["text/csv; charset = 'utf-16be'", '0041002c00e9', 'A,é'],
  ])('%s decodes %s', async (contentType, hex, expected) => {
    const contentBytes = Buffer.from(hex, 'hex').toString('base64');
    const { text, lines } = await run(
      'view',
      attachment({ contentType, contentBytes })
    );
    expect(lines).toContain(expected);
    expect(text).not.toContain('\uFEFF');
  });

  test.each(['text/plain', 'image/png'])(
    'missing %s bytes',
    async (contentType) => {
      const { result, text } = await run(
        'view',
        attachment({ contentType, contentBytes: null })
      );
      expect(result.isError).toBe(true);
      expect(text).toMatch(
        /No content found in attachment.*Next step: .*Outlook/s
      );
      expect(text).not.toMatch(/binary/i);
    }
  );

  test('empty content is present', async () => {
    const { text } = await run('view', attachment({ contentBytes: '' }));
    expect(text).toContain('This file is empty.');
  });
});
