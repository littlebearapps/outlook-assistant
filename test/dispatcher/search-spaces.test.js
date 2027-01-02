/** #569: copied filters have the same meaning in each search. */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { makeGraph, msg } = require('../helpers/fake-graph');
const { run } = require('../helpers/received-text');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();

const box = [
  msg({ id: 'hit', conv: 't-hit', subject: 'Quarterly  review' }),
  msg({
    id: 'other',
    conv: 't-other',
    subject: 'Quarterly review',
    from: 'bob@example.com',
    to: 'bob@example.com',
  }),
];
let calls;
let outputDir;
beforeEach(() => {
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  const fake = makeGraph(box, { select: true });
  calls = fake.calls;
  graph.callGraphAPIPaginated.mockImplementation(fake);
  graph.callGraphAPI.mockImplementation((token, method, endpoint, _b, p) =>
    endpoint.endsWith('/messages')
      ? fake(token, method, endpoint, p, Number(p.$top))
      : Promise.resolve(box.find((m) => endpoint.endsWith(`/${m.id}`)))
  );
});
afterEach(() => jest.restoreAllMocks());

const search = (args) => run('search-emails', args);
const grouped = (args) => search({ ...args, groupByConversation: true });
const batch = (searchQuery, query) =>
  run('export', {
    target: 'messages',
    outputDir,
    format: 'json',
    searchQuery,
    query,
  });

describe.each([
  ['search', search],
  ['grouped', grouped],
  ['export', batch],
])('%s dates', (_name, call) => {
  test.each([' ', 'T', 't'])('same bounds with %j', async (separator) => {
    const { isError } = await call({
      receivedAfter: `0001-01-01${separator}10:00+1000`,
      receivedBefore: `0050-01-01${separator}10:00z`,
    });
    expect(isError).toBe(false);
    expect(calls[0].$filter).toContain('ge 0001-01-01T00:00:00.000Z');
    expect(calls[0].$filter).toContain('le 0050-01-01T10:00:00.999Z');
  });

  test.each(['+99:00', '+9900', '-24:00', '-2400'])(
    'refuses %s as typed before sign-in',
    async (offset) => {
      for (const separator of ['T', 't', ' ']) {
        const receivedBefore = ` 2026-01-01${separator}10:00${offset} `;
        const { text, isError } = await call({ receivedBefore });
        expect(isError).toBe(true);
        expect(text).toContain(`"${receivedBefore}"`);
        expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
      }
    }
  );
});

test.each(['from', 'to', 'subject', 'query'])(
  'a blank %s alone keeps the list default',
  async (field) => {
    await search({});
    await search({ [field]: '   ' });
    expect(calls[1]).toEqual(calls[0]);
  }
);

const from = ' alice@example.com ';
const to = ' me@live.com ';
const subject = ' Quarterly  review ';

describe.each([
  ['search', search, 'hit'],
  ['grouped', grouped, 't-hit'],
])('%s filters', (_name, call, id) => {
  test.each([{ from }, { to }, { subject }, { from, subject }])(
    'trims only the ends of %j',
    async (args) => {
      const { text } = await call(args);
      expect(text).toContain(`\`${id}\``);
      expect(text).not.toContain('other`');
      if (args.subject) {
        expect(calls[0].$filter).toContain(
          "contains(subject, 'Quarterly  review')"
        );
      }
    }
  );

  test('blank fields have no effect on results or notes', async () => {
    const blanks = { from: ' ', to: '  ', subject: ' ' };
    for (const args of [{}, { unreadOnly: true }]) {
      const plain = await call(args);
      const padded = await call({ ...args, ...blanks });
      expect(padded.text).toBe(plain.text);
    }
  });
});

test.each([
  [{ from }, undefined],
  [{ subject }, undefined],
  [{ from, subject: ' ' }, undefined],
  [{ from: ' ', subject, folder: ' inbox ' }, undefined],
  [{ subject: ' ' }, subject],
  [undefined, subject],
])('export trims %j and query %j', async (filters, query) => {
  const { isError } = await batch(filters, query);
  expect(isError).toBe(false);
  expect(calls[0].endpoint).toBe('me/mailFolders/inbox/messages');
  const files = fs.readdirSync(outputDir);
  expect(files).toHaveLength(1);
  const saved = fs.readFileSync(path.join(outputDir, files[0]), 'utf8');
  expect(JSON.parse(saved).id).toBe('hit');
});

test('a blank subject alone refuses the export before sign-in', async () => {
  const { text, isError } = await batch({ subject: '  ' });
  expect(isError).toBe(true);
  expect(text).toMatch(/No emails to export/);
  expect(text).toContain('Next step:');
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(calls).toHaveLength(0);
  expect(fs.readdirSync(outputDir)).toHaveLength(0);
});
