/**
 * #117 (item 1): a `from` search in Sent Items gets a short hint that every
 * message there was sent from this mailbox, so `to` is the filter for
 * recipients. A hint, not a refusal: the search still runs as asked.
 */
const { handleSearchEmails } = require('../../email/search');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { makeGraph, msg, day } = require('../helpers/fake-graph');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

enableSharedMailbox();

const BOX = Array.from({ length: 6 }, (_, i) =>
  msg({
    id: `s${i}`,
    date: day(i),
    subject: `Proposal ${i}`,
    from: 'me@live.com',
    fromName: 'Me',
    to: i % 2 ? 'jane@client.com' : 'bob@corp.com',
  })
);
const HINT = 'message in Sent Items was sent from this mailbox';

let graph;
beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockImplementation((_t, folder, mailbox) => {
    const prefix = mailbox ? `users/${mailbox}` : 'me';
    return Promise.resolve(
      /^(sent|sentitems|sent items)$/i.test(folder)
        ? `${prefix}/mailFolders/sentItems/messages`
        : `${prefix}/mailFolders/inbox/messages`
    );
  });
  graph = makeGraph(BOX, { select: true });
  callGraphAPIPaginated.mockImplementation(graph);
});
afterEach(() => {
  console.error.mockRestore();
});

describe.each(['sentitems', 'sent', 'Sent Items', 'SENTITEMS'])(
  'folder %j with `from`',
  (folder) => {
    test('no match: the hint points at `to`, and the search still ran', async () => {
      const result = await handleSearchEmails({ folder, from: 'jane' });
      const text = result.content[0].text;

      expect(result.isError).toBeFalsy();
      expect(text).toContain('No emails found');
      expect(text).toContain(HINT);
      expect(text).toContain(
        '`from` usually matches only its own name or address'
      );
      expect(text).toContain('use `to`');
      expect(graph.calls.length).toBeGreaterThan(0);
    });

    test('with matches: the results are shown with the hint', async () => {
      const result = await handleSearchEmails({ folder, from: 'me@live.com' });
      const text = result.content[0].text;

      expect(text).toContain('Proposal 5');
      expect(text).toContain(HINT);
    });
  }
);

test('a shared mailbox’s Sent Items gets the hint too', async () => {
  const result = await handleSearchEmails({
    folder: 'sentitems',
    from: 'jane',
    sharedMailbox: 'team@corp.com',
  });
  expect(resolveFolderPath).toHaveBeenCalledWith(
    'token',
    'sentitems',
    'team@corp.com'
  );
  expect(result.content[0].text).toContain(HINT);
});

describe('no hint', () => {
  test.each([
    ['`to` in Sent Items', { folder: 'sentitems', to: 'jane' }],
    [
      '`from` and `to` in Sent Items',
      { folder: 'sentitems', from: 'me@live.com', to: 'jane' },
    ],
    ['`subject` in Sent Items', { folder: 'sentitems', subject: 'proposal' }],
    ['`from` in the Inbox', { folder: 'inbox', from: 'me@live.com' }],
    ['`from` across all folders', { searchAllFolders: true, from: 'jane' }],
  ])('%s', async (_name, args) => {
    const result = await handleSearchEmails(args);
    expect(result.content[0].text).not.toContain(HINT);
  });
});

// The real resolver returns `mailFolders/<id>/messages` for a localised
// display name such as "Gesendete Elemente", so it isn't recognised: telling
// would take another request. No hint, and nothing else changes.
test('a localised Sent Items name resolved to a folder ID: no hint', async () => {
  resolveFolderPath.mockResolvedValue('me/mailFolders/AAMkAGI2TAAA=/messages');
  const result = await handleSearchEmails({
    folder: 'Gesendete Elemente',
    from: 'x',
  });
  expect(result.isError).toBeFalsy();
  expect(result.content[0].text).not.toContain(HINT);
});
