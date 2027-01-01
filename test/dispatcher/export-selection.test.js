/** A client's blank fields must never select the newest mail (#559). */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../../config');
const { tokenStorage } = require('../../auth');
const { TOOLS } = require('../../tools');
const graph = require('../../utils/graph-api');
const { message, run, serve } = require('../helpers/received-text');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

useScratchTmpdir();
enableSharedMailbox('read');

let outputDir;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'batch-')),
    'out'
  );
  serve(message());
});
afterEach(() => jest.restoreAllMocks());

const batch = (args) =>
  run('export', { target: 'messages', format: 'csv', outputDir, ...args });

async function refused(args, reason) {
  const { text, isError } = await batch(args);
  expect(isError).toBe(true);
  expect(text).toMatch(reason);
  expect(text).toContain('Next step:');
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(graph.callGraphAPI).not.toHaveBeenCalled();
  expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  expect(graph.callGraphAPIRaw).not.toHaveBeenCalled();
  expect(graph.callGraphAPIBatch).not.toHaveBeenCalled();
  expect(fs.existsSync(outputDir)).toBe(false);
  return text;
}

const fields = ['folder', 'from', 'subject', 'receivedAfter', 'receivedBefore'];
const blanks = Object.fromEntries(fields.map((key) => [key, ' \t']));
const sharedMailbox = 'team@example.com';

describe.each(['', ' \t'])('blank value %j', (blank) => {
  test.each(fields)('%s alone selects nothing', (field) =>
    refused({ searchQuery: { [field]: blank } }, /No emails to export/)
  );

  test('query alone selects nothing', () =>
    refused({ query: blank }, /No emails to export/));

  test.each(fields)('%s leaves the other filter intact', async (field) => {
    const filter =
      field === 'subject' ? { from: 'a@x.com' } : { subject: 'day' };
    const plain = await batch({ searchQuery: filter });
    const padded = await batch({
      query: blank,
      searchQuery: { ...filter, [field]: blank },
    });
    expect(plain.meta.successful).toBe(1);
    expect(padded.meta?.successful).toBe(1);
    const calls = graph.callGraphAPIPaginated.mock.calls;
    expect(calls[1]).toEqual(calls[0]);
  });
});

test('all fields blank in a shared mailbox', () =>
  refused(
    { sharedMailbox, searchQuery: blanks, query: ' ' },
    /No emails to export/
  ));

test('the schema describes the limit for searches only', () => {
  const { inputSchema, description } = TOOLS.find(
    (tool) => tool.name === 'export'
  );
  const { maxResults } = inputSchema.properties.searchQuery.properties;
  expect(maxResults.type).toBe('number');
  expect(maxResults.minimum).toBeUndefined();
  expect(maxResults.description).toMatch(/whole number of at least 1/);
  expect(description).toMatch(/when the IDs come from a shared mailbox/i);
});

test.each(['', ' \t'])(
  'a blank numeric limit %j is a type error',
  (maxResults) =>
    refused(
      { searchQuery: { maxResults } },
      /searchQuery\.maxResults: expected number, got string/
    )
);

test.each([0, '0', -1, 1.5, '2.5'])(
  'refuses maxResults %j',
  async (maxResults) => {
    const text = await refused(
      { searchQuery: { maxResults } },
      /searchQuery\.maxResults/
    );
    expect(text).toContain(
      `must be a whole number of at least 1 (got ${maxResults})`
    );
    expect(text).toContain(
      'Pass a whole number from 1 to 100, or leave it out for the default.'
    );
  }
);

test('blank IDs cannot bypass the search limit', () =>
  refused(
    { emailIds: [' '], searchQuery: { subject: 'day', maxResults: 0 } },
    /searchQuery\.maxResults/
  ));

test.each([
  [{ folder: 'drafts' }, 'drafts', 25],
  [{ maxResults: 1 }, 'inbox', 1],
  [{ maxResults: 101 }, 'inbox', 100],
])(
  'newest mail with %j, even beside blanks',
  async (searchQuery, folder, limit) => {
    for (const filters of [searchQuery, { ...blanks, ...searchQuery }]) {
      const result = await batch({ searchQuery: filters, query: ' ' });
      expect(result.meta?.successful).toBe(1);
      const [, , endpoint, params, count] =
        graph.callGraphAPIPaginated.mock.calls.at(-1);
      expect(endpoint).toBe(`me/mailFolders/${folder}/messages`);
      expect(count).toBe(limit);
      expect(params).toMatchObject({
        $orderby: 'receivedDateTime desc',
        $filter: 'receivedDateTime ge 1900-01-01T00:00:00Z',
        $top: limit + 1,
      });
    }
  }
);

test.each([{}, { searchQuery: blanks, query: ' ' }])(
  'explains blank IDs without a search %j',
  (args) => refused({ emailIds: ['', '  '], ...args }, /emailIds.*blank/i)
);

test.each([
  { searchQuery: { subject: 'day' }, query: ' ' },
  { searchQuery: { subject: ' ' }, query: ' day ' },
])('blank IDs leave a shared search %j in place', async (args) => {
  const result = await batch({ sharedMailbox, emailIds: ['', ' '], ...args });
  expect(result.meta?.successful).toBe(1);
  const [, , endpoint, params] = graph.callGraphAPIPaginated.mock.calls[0];
  expect(endpoint).toBe(`users/${sharedMailbox}/mailFolders/inbox/messages`);
  expect(params.$filter).toContain("contains(subject, 'day')");
  expect(graph.callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
    `users/${sharedMailbox}/messages/m1`,
  ]);
});

test.each(['json', 'csv'])(
  '%s counts blanks separately from repeats',
  async (format) => {
    const result = await batch({
      format,
      emailIds: ['', 'm1', ' ', '', 'm1'],
      searchQuery: { subject: 'ignored', maxResults: 0 },
    });
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
    expect(graph.callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
      'me/messages/m1',
    ]);
    expect(result.meta).toMatchObject({ total: 1, successful: 1 });
    expect(result.text).toMatch(/3 blank entries.*ignored/);
    expect(result.text).toContain('1 repeated ID');
  }
);

test.each([0, '0', -1, 1.5])(
  'IDs win with JSON text, blank dates and limit %j',
  async (maxResults) => {
    const result = await batch({
      emailIds: '["m1"]',
      searchQuery: JSON.stringify({ ...blanks, maxResults }),
      query: ' ',
    });
    expect(result.meta?.successful).toBe(1);
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  }
);

test('IDs still require a valid date', () =>
  refused(
    { emailIds: ['m1'], searchQuery: { receivedAfter: 'soon' } },
    /searchQuery\.receivedAfter.*not a valid date/
  ));

describe('a search date in an unknown timezone (#587)', () => {
  const searchQuery = { receivedAfter: '2026-03-02' };
  beforeEach(() => {
    jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Melbourne');
  });

  test('non-blank IDs need no timezone conversion', async () => {
    const result = await batch({ emailIds: [' ', 'm1'], searchQuery });
    expect(result.meta?.successful).toBe(1);
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
    expect(graph.callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
      'me/messages/m1',
    ]);
  });

  test('IDs still require the second date to be possible (#402)', () =>
    refused(
      {
        emailIds: ['m1'],
        searchQuery: { ...searchQuery, receivedBefore: '2026-02-30' },
      },
      /searchQuery\.receivedBefore.*not a valid date/
    ));

  test('blank IDs still need a usable search date', () =>
    refused({ emailIds: [' '], searchQuery }, /OUTLOOK_DEFAULT_TIMEZONE/));
});

describe.each(['message', 'messages'])('export target=%s', (target) => {
  test.each([null, undefined, 'bad'])(
    'the filename treats %j as undated (#587)',
    async (receivedDateTime) => {
      serve(message({ receivedDateTime }));
      const single = target === 'message';
      const result = single
        ? await run('export', { target, id: 'm1', outputDir })
        : await batch({ emailIds: ['m1'], format: 'json' });
      const file = single
        ? result.meta.filePath
        : result.meta.manifest[0].filePath;
      expect(path.basename(file)).toMatch(/^undated_/);
      expect(result.text).not.toContain('1970');
    }
  );
});

test('a failed batch still reports the blank it skipped', async () => {
  graph.callGraphAPI.mockRejectedValue(
    new Error('API call failed with status 404')
  );
  const result = await batch({ emailIds: [' ', 'm1'] });
  expect(result.isError).toBe(true);
  expect(result.meta).toMatchObject({ total: 1, failed: 1 });
  expect(result.text).toMatch(/1 blank entry.*ignored/);
  expect(graph.callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
    'me/messages/m1',
  ]);
});
