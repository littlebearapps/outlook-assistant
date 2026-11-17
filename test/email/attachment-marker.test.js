/**
 * #367: the 📎 attachment marker at `standard` verbosity. Plain listings and
 * `from`, `subject` and `hasAttachments` searches use the lean `list` field
 * preset, which had no `hasAttachments`, so Graph never returned the field and
 * the marker never showed. The fake Graph here returns only the `$select`ed
 * fields, as Graph does, so the marker shows only when the field was asked for.
 */
const { TOOLS } = require('../../tools');
const handleListEmails = require('../../email/list');
const { handleSearchEmails } = require('../../email/search');
const { getEmailFields } = require('../../utils/field-presets');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');
const { makeGraph, msg, day } = require('../helpers/fake-graph');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

const searchEmails = TOOLS.find((t) => t.name === 'search-emails').handler;

// Twelve messages, newest last; every third has an attachment.
const BOX = Array.from({ length: 12 }, (_, i) =>
  msg({
    id: `a${i}`,
    date: day(i),
    subject: i % 2 ? `Receipt ${i}` : `Note ${i}`,
    from: i % 4 === 0 ? 'shop@withaccounting.com' : 'alice@example.com',
    att: i % 3 === 0,
  })
);
const WITH_ATTACHMENT = BOX.filter((m) => m.hasAttachments).map((m) => m.id);

let graph;
beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
  graph = makeGraph(BOX, { select: true });
  callGraphAPIPaginated.mockImplementation(graph);
});
afterEach(() => {
  console.error.mockRestore();
});

/** IDs of the rows rendered with the marker, and of all rows. */
function rows(text) {
  const blocks = text.split(/\n\n(?=\d+\. )/).filter((b) => /ID: `/.test(b));
  const id = (b) => /ID: `([^`]+)`/.exec(b)[1];
  return {
    all: blocks.map(id),
    marked: blocks.filter((b) => /^\d+\. .*📎/.test(b)).map(id),
  };
}

test('the list preset asks for hasAttachments', () => {
  expect(getEmailFields('list').split(',')).toContain('hasAttachments');
});

describe.each([
  [
    'plain listing (search-emails list mode)',
    () => searchEmails({ count: 12 }),
  ],
  ['plain listing (list handler)', () => handleListEmails({ count: 12 })],
  [
    'hasAttachments search',
    () =>
      handleSearchEmails({
        hasAttachments: true,
        searchAllFolders: true,
        count: 10,
      }),
  ],
  ['from search', () => handleSearchEmails({ from: 'withaccounting' })],
  ['subject search', () => handleSearchEmails({ subject: 'receipt' })],
])('%s at standard verbosity', (_name, call) => {
  test('marks every row with an attachment, and only those', async () => {
    const result = await call();
    expect(result.isError).toBeFalsy();
    const { all, marked } = rows(result.content[0].text);
    expect(all.length).toBeGreaterThan(0);
    expect(marked.length).toBeGreaterThan(0);
    expect(marked).toEqual(all.filter((id) => WITH_ATTACHMENT.includes(id)));
    // Every request that returned rows asked for the field.
    for (const c of graph.calls.filter((x) => x.$select)) {
      expect(c.$select.split(',')).toContain('hasAttachments');
    }
  });
});

test('minimal verbosity is unchanged: no marker, one line per email', async () => {
  const result = await searchEmails({
    count: 12,
    outputVerbosity: 'minimal',
  });
  const text = result.content[0].text;
  expect(text).not.toContain('📎');
  expect(text).toMatch(/^1\. a11 \| Receipt 11 \| alice@example.com$/m);
});
