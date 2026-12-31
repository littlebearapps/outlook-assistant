/**
 * Every export target × format pair (#447): a supported pair writes that
 * format under the matching extension; an unsupported one is refused before
 * sign-in, any Graph request or any directory is created, and the next step
 * lists what the target can write. Batch export used to write JSON into
 * `.md` files for `mbox` and `html` and report success.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { emailTools } = require('../../email');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const tool = emailTools.find((t) => t.name === 'export');
const SCHEMA_FORMATS = tool.inputSchema.properties.format.enum;

const EMAIL = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  toRecipients: [{ emailAddress: { address: 'me@example.com' } }],
  receivedDateTime: '2026-09-30T00:00:00Z',
  body: { contentType: 'text', content: 'hi there' },
};
const MIME = 'Subject: Hello\r\n\r\nhi there\r\n';

/** What each target can write, and the extension it must use. */
const SUPPORTED = {
  message: {
    mime: 'eml',
    eml: 'eml',
    markdown: 'md',
    json: 'json',
    csv: 'csv',
  },
  messages: {
    mime: 'eml',
    eml: 'eml',
    markdown: 'md',
    json: 'json',
    csv: 'csv',
  },
  conversation: {
    eml: 'eml',
    mbox: 'mbox',
    markdown: 'md',
    json: 'json',
    html: 'html',
    csv: 'csv',
  },
};

/** How to recognise each kind of file by its content. */
const LOOKS_LIKE = {
  eml: (text) => text === MIME,
  mbox: (text) => text.startsWith('From sam@example.com '),
  md: (text) => text.includes('hi there') && !/^\s*[[{<]/.test(text),
  json: (text) => typeof JSON.parse(text) === 'object',
  html: (text) => text.startsWith('<!DOCTYPE html>'),
  csv: (text) => /^\W?[A-Za-z ]+,/.test(text) && text.includes('Hello'),
};

/** The four ways to call the tool; a search is target=messages too. */
const CALLS = [
  ['message', 'by id', { id: 'm1' }],
  ['messages', 'by emailIds', { emailIds: ['m1'] }],
  ['messages', 'by search', { searchQuery: { subject: 'Hello' } }],
  ['conversation', 'by conversationId', { conversationId: 'c1' }],
];

let scratch;
let outputDir;

const filesIn = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesIn(full) : [full];
  });

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockImplementation((_token, _method, url) =>
    Promise.resolve(/messages\/m1$/.test(url) ? EMAIL : { value: [EMAIL] })
  );
  callGraphAPIRaw.mockResolvedValue(Buffer.from(MIME));
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-export-formats-'));
  outputDir = path.join(scratch, 'new', 'dir');
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const pairs = CALLS.flatMap(([target, how, args]) =>
  [...SCHEMA_FORMATS, 'xml'].map((format) => [target, how, format, args])
);
const isSupported = ([target, , format]) => format in SUPPORTED[target];

describe('export target × format (#447)', () => {
  test.each(pairs.filter(isSupported))(
    'target=%s %s writes %s',
    async (target, _how, format, args) => {
      const result = await tool.handler({ target, format, outputDir, ...args });

      expect(result.isError).toBeUndefined();
      const files = filesIn(outputDir);
      expect(files).toHaveLength(1);
      const ext = SUPPORTED[target][format];
      expect(path.extname(files[0])).toBe(`.${ext}`);
      expect(LOOKS_LIKE[ext](fs.readFileSync(files[0], 'utf8'))).toBe(true);
    }
  );

  test.each(pairs.filter((pair) => !isSupported(pair)))(
    'target=%s %s refuses %s before doing anything',
    async (target, _how, format, args) => {
      const result = await tool.handler({ target, format, outputDir, ...args });
      const { text } = result.content[0];

      expect(result.isError).toBe(true);
      expect(text).toContain(format);
      const step = text.split('Next step: ')[1];
      expect(step).toContain(`target=${target}`);
      expect(step).toContain(Object.keys(SUPPORTED[target]).join(', '));
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(callGraphAPIRaw).not.toHaveBeenCalled();
      expect(fs.readdirSync(scratch)).toEqual([]);
    }
  );

  test.each(CALLS)(
    'target=%s %s defaults to Markdown',
    async (target, _how, args) => {
      const result = await tool.handler({ target, outputDir, ...args });

      expect(result.isError).toBeUndefined();
      const files = filesIn(outputDir);
      expect(files.map((f) => path.extname(f))).toEqual(['.md']);
      expect(LOOKS_LIKE.md(fs.readFileSync(files[0], 'utf8'))).toBe(true);
    }
  );

  test('a refused format does not touch the savePath file', async () => {
    const savePath = path.join(scratch, 'keep.html');
    fs.writeFileSync(savePath, 'keep me');

    const result = await tool.handler({
      id: 'm1',
      format: 'html',
      savePath,
      overwrite: true,
    });

    expect(result.isError).toBe(true);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(fs.readFileSync(savePath, 'utf8')).toBe('keep me');
  });

  test('a refusal says which target does write the format', async () => {
    const result = await tool.handler({
      target: 'messages',
      format: 'mbox',
      emailIds: ['m1'],
      outputDir,
    });
    expect(result.content[0].text).toContain('target=conversation');
  });

  test('the schema description lists the same formats per target', () => {
    const { description } = tool.inputSchema.properties.format;
    for (const [target, formats] of Object.entries(SUPPORTED)) {
      expect(description).toContain(
        `target=${target}: ${Object.keys(formats).join('/')}`
      );
    }
  });
});
