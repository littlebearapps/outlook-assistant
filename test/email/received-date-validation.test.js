/**
 * #402: an invalid `receivedAfter`/`receivedBefore` is refused, with the same
 * tool error, by every tool that takes one: search-emails, its conversation
 * listing (`groupByConversation`) and export's `searchQuery`. Before, search
 * dropped it (#400 fixed that), the conversation listing ignored it, and export
 * threw a raw RangeError, and `2026-02-30` rolled over to 2 March everywhere.
 * The refusal comes before sign-in, folder resolution or any Graph request.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TOOLS } = require('../../tools');
const {
  callGraphAPI,
  callGraphAPIPaginated,
  callGraphAPIRaw,
} = require('../../utils/graph-api');
const config = require('../../config');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { DATE_FILTER_FORMAT } = require('../../utils/date-filter');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

const tool = (name) => TOOLS.find((t) => t.name === name).handler;

let tmpDir;
beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
  callGraphAPI.mockResolvedValue({ value: [] });
  callGraphAPIPaginated.mockResolvedValue({ value: [] });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-dates-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Each tool, with the date put where that tool reads it.
const TOOLS_UNDER_TEST = [
  [
    'search-emails',
    'receivedAfter',
    (key, value) => tool('search-emails')({ query: 'invoice', [key]: value }),
  ],
  [
    'search-emails (structured filter)',
    'receivedBefore',
    (key, value) =>
      tool('search-emails')({ from: 'bob@corp.com', [key]: value }),
  ],
  [
    'search-emails groupByConversation',
    'receivedAfter',
    (key, value) =>
      tool('search-emails')({ groupByConversation: true, [key]: value }),
  ],
  [
    'search-emails groupByConversation',
    'receivedBefore',
    (key, value) =>
      tool('search-emails')({ groupByConversation: true, [key]: value }),
  ],
  [
    'export target=messages',
    'searchQuery.receivedAfter',
    (key, value) =>
      tool('export')({
        target: 'messages',
        outputDir: path.join(tmpDir, 'out'),
        searchQuery: { subject: 'invoice', [key.split('.')[1]]: value },
      }),
  ],
  [
    'export target=messages',
    'searchQuery.receivedBefore',
    (key, value) =>
      tool('export')({
        target: 'messages',
        outputDir: path.join(tmpDir, 'out'),
        searchQuery: { [key.split('.')[1]]: value },
      }),
  ],
];

describe.each(TOOLS_UNDER_TEST)('%s, %s', (_name, key, call) => {
  test.each(['2026-02-30', '2026-02-29', 'not-a-date', '2026-13-01'])(
    'refuses %j before sign-in or any request',
    async (value) => {
      const result = await call(key, value);

      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain(`\`${key}\` is not a valid date: "${value}"`);
      expect(text).toContain(DATE_FILTER_FORMAT);
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(resolveFolderPath).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(callGraphAPIPaginated).not.toHaveBeenCalled();
      expect(callGraphAPIRaw).not.toHaveBeenCalled();
      // export: nothing was created on disk either
      expect(fs.existsSync(path.join(tmpDir, 'out'))).toBe(false);
    }
  );

  test.each([
    '2026-02-28',
    '2028-02-29',
    '2026-02-28T09:30:00Z',
    '2026-02-28T09:30:00+10:00',
    '2026-02-28T09:30:00.123Z',
    '2026-02-28T09:30Z',
  ])('accepts %j and sends it as the same instant', async (value) => {
    const result = await call(key, value);

    expect(result.isError).toBeFalsy();
    // Date-only inputs start at Melbourne midnight in February (#587).
    const instant = new Date(
      value.length === 10 ? `${value}T00:00+11:00` : value
    ).toISOString();
    // Up to the end of a whole second: Graph compares fractions (#530).
    const clause = /After$/.test(key)
      ? `receivedDateTime ge ${instant}`
      : `receivedDateTime le ${instant.replace('.000Z', '.999Z')}`;
    const filters = [
      ...callGraphAPI.mock.calls.map((c) => c[4]?.$filter),
      ...callGraphAPIPaginated.mock.calls.map((c) => c[3]?.$filter),
    ];
    expect(filters.some((f) => f && f.includes(clause))).toBe(true);
  });
});

test('search-emails: 2026-02-30 alone is refused, not read as 2 March', async () => {
  const result = await tool('search-emails')({ receivedAfter: '2026-02-30' });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(
    '`receivedAfter` is not a valid date: "2026-02-30"'
  );
  expect(callGraphAPIPaginated).not.toHaveBeenCalled();
  expect(ensureAuthenticated).not.toHaveBeenCalled();
});

test('export: an invalid date is a tool error, not a raw RangeError', async () => {
  const result = await tool('export')({
    target: 'messages',
    outputDir: tmpDir,
    searchQuery: { receivedAfter: 'soon' },
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).not.toMatch(/RangeError|Invalid time value/);
});
