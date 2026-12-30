/**
 * `search-emails` with `conversationId`, `internetMessageId` or `deltaMode`
 * returns the thread, the message or the changes, whatever filters the call
 * gives as well. It said nothing about them, so unfiltered mail read as the
 * filtered answer. The result now names the filters that were not applied.
 */
jest.mock('../../utils/graph-api');

const graph = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { DEFAULT_LIMITS } = require('../../utils/response-formatter');

const dispatch = createRequestHandler(TOOLS);
const DELTA =
  'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=t';

const message = (id, body = 'Hello') => ({
  id,
  subject: 'Budget',
  from: { emailAddress: { name: 'Ann', address: 'ann@example.com' } },
  toRecipients: [],
  receivedDateTime: '2026-03-01T10:00:00Z',
  isRead: true,
  body: { contentType: 'text', content: body },
});

let found;
let requests;
beforeEach(() => {
  found = [message('m1')];
  requests = [];
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  const answer = (_token, _method, endpoint, ...rest) => {
    requests.push([endpoint, ...rest]);
    return Promise.resolve({ value: found, '@odata.deltaLink': DELTA });
  };
  graph.callGraphAPI.mockImplementation(answer);
  graph.callGraphAPIPaginated.mockImplementation(answer);
});
afterEach(() => jest.restoreAllMocks());

/** One search: its text, the note in it and the requests it made. */
async function search(args) {
  requests = [];
  const { isError, content } = await dispatch({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: args },
    id: 1,
  });
  expect(isError).toBeUndefined();
  const { text } = content[0];
  const notes = text.split('\n').filter((line) => /not applied/.test(line));
  return { text, notes, requests };
}

const MODES = [
  ['conversationId', { conversationId: 'c1' }],
  ['internetMessageId', { internetMessageId: '<a@example.com>' }],
  ['deltaMode', { deltaMode: true }],
];
const FILTERS = {
  query: 'budget',
  searchExpression: 'from:ann',
  kqlQuery: 'from:ann',
  from: 'bob@example.com',
  to: 'bob',
  subject: 'Budget',
  hasAttachments: true,
  unreadOnly: true,
  receivedAfter: '2026-01-01T00:00:00Z',
  receivedBefore: '2026-02-01T00:00:00Z',
  groupByConversation: true,
};
const FILLER = {
  query: '',
  searchExpression: ' ',
  kqlQuery: null,
  from: '',
  to: null,
  subject: '',
  hasAttachments: false,
  unreadOnly: false,
  receivedAfter: '',
  receivedBefore: null,
  groupByConversation: false,
  searchAllFolders: false,
  deltaToken: '',
  count: 0,
  folder: '',
};

describe.each(MODES)('%s', (name, mode) => {
  test.each(Object.entries(FILTERS))('with %s', async (filter, value) => {
    const plain = await search(mode);
    const {
      text,
      notes,
      requests: made,
    } = await search({
      ...mode,
      [filter]: value,
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(
      new RegExp(`^> \`${name}\` .*, so \`${filter}\` was not applied\\.$`)
    );
    // Dropping the mode can fail, or leave the filter ignored by another one;
    // and a thread is read up to 100 messages, so not whole.
    expect(notes[0]).not.toMatch(/leave|whole/);
    // The same call, and the same answer below the note.
    expect(made).toEqual(plain.requests);
    expect(text.replace(`${notes[0]}\n\n`, '')).toBe(plain.text);
  });

  test('every one of them, in one note', async () => {
    const { notes } = await search({ ...mode, ...FILTERS });
    expect(notes).toHaveLength(1);
    for (const filter of Object.keys(FILTERS)) {
      expect(notes[0]).toContain(`\`${filter}\``);
    }
    expect(notes[0]).toMatch(/ and `groupByConversation` were not applied\./);
  });

  test.each(['minimal', 'standard', 'full'])(
    'at outputVerbosity %s',
    async (outputVerbosity) => {
      const { notes } = await search({ ...mode, outputVerbosity, from: 'x' });
      expect(notes).toHaveLength(1);
    }
  );

  test('unused fields a client fills in are not named', async () => {
    expect((await search({ ...mode, ...FILLER })).notes).toEqual([]);
    expect((await search(mode)).notes).toEqual([]);
  });

  test('nothing found: still said', async () => {
    if (name === 'conversationId') return; // An error there, with no mail to misread
    found = [];
    expect((await search({ ...mode, unreadOnly: true })).notes).toHaveLength(1);
  });
});

describe('where it looked', () => {
  test.each(MODES.slice(0, 2))(
    '%s looks in every folder',
    async (_name, mode) => {
      const { notes } = await search({ ...mode, folder: 'Archive' });
      expect(notes[0]).toContain('`folder` was not applied');
      // The default, and a call that wants every folder
      for (const args of [
        { folder: 'inbox' },
        { folder: 'Inbox' },
        { searchAllFolders: true },
        { folder: 'Archive', searchAllFolders: true },
      ]) {
        expect((await search({ ...mode, ...args })).notes).toEqual([]);
      }
    }
  );

  test('deltaMode reads one folder', async () => {
    const one = { deltaMode: true, folder: 'sentitems' };
    expect((await search(one)).notes).toEqual([]);
    const { notes } = await search({ deltaMode: true, searchAllFolders: true });
    expect(notes[0]).toContain('`searchAllFolders` was not applied');
    // With a token, which names the folder itself, as documented
    const next = await search({ ...one, deltaToken: DELTA });
    expect(next.notes).toEqual([]);
  });
});

test('two lookups at once: which one was used', async () => {
  const both = await search({
    deltaMode: true,
    internetMessageId: '<a@example.com>',
    conversationId: 'c1',
  });
  expect(both.notes[0]).toContain(
    '`internetMessageId` and `conversationId` were not applied'
  );
  const id = await search({
    internetMessageId: '<a@example.com>',
    conversationId: 'c1',
  });
  expect(id.notes[0]).toContain('`conversationId` was not applied');
});

test('a thread cut to fit keeps to its limit, note included', async () => {
  found = Array.from({ length: 60 }, (_, i) =>
    message(`m${i}`, 'x'.repeat(5000))
  );
  const { text, notes } = await search({
    conversationId: 'c1',
    outputVerbosity: 'full',
    ...FILTERS,
  });
  expect(notes).toHaveLength(1);
  expect(text.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxThreadChars);
});

test('a search that applies its filters has no such note', async () => {
  const { notes } = await search({ from: 'ann@example.com', unreadOnly: true });
  expect(notes).toEqual([]);
});
