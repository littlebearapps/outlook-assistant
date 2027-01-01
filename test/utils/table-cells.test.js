/**
 * Text that isn't ours stays in its cell in every Markdown table the server
 * prints (#509). The shared mailbox list is in shared-mailbox-list.test.js.
 */
const { expectLinear } = require('../helpers/linear-time');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  tableCell,
  codeSpan,
  formatEmailFull,
  formatEmailListAsTable,
} = require('../../utils/response-formatter');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleListCategories } = require('../../categories');
const handleGetFolderStats = require('../../folder/stats');
const { handleAbout } = require('../../auth/tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { mockSinglePage } = require('../helpers/graph-pages');
const {
  rowCells,
  shownText,
  readCodeSpan,
} = require('../helpers/markdown-cells');

const AWKWARD = [
  'Q1 | Q2',
  'x\\| y',
  'x\\\\| y',
  'x\\\\\\| y',
  '||',
  '\\|',
  'end\\',
  'end|',
  'DOMAIN\\user | z',
];

/** The cells of the row starting with `label`, the same in every renderer. */
function cellsOf(text, label) {
  const row = text.split('\n').find((line) => line.startsWith(`| ${label} |`));
  const [first, ...others] = Object.values(rowCells(row));
  for (const cells of others) expect(cells).toEqual(first);
  return first;
}

const email = (value) => ({
  id: 'm1',
  subject: value,
  from: { emailAddress: { name: value, address: 'a@example.com' } },
  toRecipients: [{ emailAddress: { name: value, address: 't@example.com' } }],
  ccRecipients: [{ emailAddress: { name: value, address: 'c@example.com' } }],
  receivedDateTime: '2026-09-30T00:00:00Z',
  body: { contentType: 'text', content: 'hi' },
});

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
});

afterEach(() => {
  console.error.mockRestore();
});

describe('tableCell', () => {
  test.each(AWKWARD)('%j is one cell, shown in full', (value) => {
    const cells = cellsOf(`| 1 | ${tableCell(value)} | next |`, '1');
    expect(cells).toHaveLength(3);
    expect(shownText(cells[1])).toBe(value);
    expect(cells[2]).toBe('next');
  });

  test('line breaks and control characters become a space', () => {
    expect(tableCell('a\r\n| b\u2028c\x00')).toBe('a \\| b c');
  });

  test('backslashes away from a `|` are left as they are', () => {
    expect(tableCell('C:\\Users\\me')).toBe('C:\\Users\\me');
  });

  test('a missing value is an empty cell', () => {
    expect([null, undefined, ''].map(tableCell)).toEqual(['', '', '']);
  });

  test('a long run of backslashes takes linear time', async () => {
    await expectLinear((n) => '\\'.repeat(n), 200000, tableCell);
  });
});

describe('tables', () => {
  test.each(AWKWARD)('emails at full verbosity: %j', (value) => {
    const text = formatEmailFull(email(value), 1);
    for (const [label, address] of [
      ['From', 'a@example.com'],
      ['To', 't@example.com'],
      ['CC', 'c@example.com'],
    ]) {
      const cells = cellsOf(text, label);
      expect(cells).toHaveLength(2);
      expect(shownText(cells[1])).toBe(`${value} <${address}>`);
    }
  });

  test.each(AWKWARD)('compact email table: %j', (value) => {
    const cells = cellsOf(formatEmailListAsTable([email(value)], 'inbox'), '1');
    expect(cells).toHaveLength(6);
    expect(cells.slice(3, 5).map(shownText)).toEqual([value, value]);
  });

  test.each(AWKWARD)('category list: %j', async (displayName) => {
    callGraphAPI.mockResolvedValue({
      value: [{ id: 'c1', displayName, color: 'preset0' }],
    });
    const text = (await handleListCategories({})).content[0].text;
    const row = text.split('\n').find((line) => line.endsWith('| c1 |'));
    for (const cells of Object.values(rowCells(row))) {
      expect(cells).toHaveLength(3);
      expect(shownText(cells[0])).toBe(displayName);
    }
  });

  test.each(AWKWARD)('folder statistics: %j', async (displayName) => {
    callGraphAPI.mockResolvedValue({ id: 'f1', displayName });
    const result = await handleGetFolderStats({
      folder: 'inbox',
      outputVerbosity: 'full',
    });
    const cells = cellsOf(result.content[0].text, 'Display Name');
    expect(cells).toHaveLength(2);
    expect(shownText(cells[1])).toBe(displayName);
  });

  test.each(AWKWARD)('the signed-in mailbox: %j', async (displayName) => {
    callGraphAPI.mockResolvedValue({ displayName, mail: 'me@example.com' });
    const cells = cellsOf((await handleAbout()).content[0].text, 'Mailbox');
    expect(cells).toHaveLength(2);
    expect(shownText(cells[1])).toBe(`${displayName} <me@example.com>`);
  });
});

describe('export summaries', () => {
  let outputDir;

  beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-a|b-'));
  });

  afterEach(() => {
    fs.rmSync(outputDir, { recursive: true, force: true });
  });

  const exportOne = async (message) => {
    callGraphAPI.mockResolvedValue(message);
    const result = await handleExportEmail({
      id: 'm1',
      format: 'json',
      outputDir,
    });
    expect(result.isError).toBeUndefined();
    return result.content[0].text;
  };

  test.each(AWKWARD)('one message: %j', async (value) => {
    const text = await exportOne(email(value));
    for (const label of ['Subject', 'From']) {
      const cells = cellsOf(text, label);
      expect(cells).toHaveLength(2);
      expect(shownText(cells[1])).toBe(value);
    }
    const file = cellsOf(text, 'File');
    expect(file).toHaveLength(2);
    expect(readCodeSpan(file[1]).shown).toBe(
      path.join(outputDir, fs.readdirSync(outputDir)[0])
    );
  });

  test.each([null, undefined, ''])(
    'one message with subject %j and no sender',
    async (subject) => {
      const text = await exportOne({ ...email(subject), from: undefined });
      expect(cellsOf(text, 'Subject')[1]).toBe('(no subject)');
      expect(cellsOf(text, 'From')[1]).toBe('Unknown');
    }
  );

  test.each([
    ['json', 'Output Directory'],
    ['csv', 'Output File'],
  ])('a batch as %s names its path', async (format, label) => {
    callGraphAPI.mockResolvedValue(email('Hi'));
    const result = await handleBatchExportEmails({
      emailIds: ['m1'],
      format,
      outputDir,
    });
    const cells = cellsOf(result.content[0].text, label);
    expect(cells).toHaveLength(2);
    expect(readCodeSpan(cells[1]).shown).toContain(outputDir);
  });
});

test('a code span in a cell keeps its `|`', () => {
  const cells = cellsOf(`| 1 | ${tableCell(codeSpan('a`|b'))} |`, '1');
  expect(readCodeSpan(cells[1]).shown).toBe('a`|b');
});
