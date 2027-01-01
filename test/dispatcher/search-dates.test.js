/** A search day starts where the displayed day starts (#587). */
jest.mock('../../utils/graph-api');

const os = require('os');
const fs = require('fs');
const { join } = require('path');
const { execFileSync } = require('child_process');
const config = require('../../config');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { makeGraph, msg } = require('../helpers/fake-graph');
const { run } = require('../helpers/received-text');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();
const search = (args) => run('search-emails', args);
const grouped = (args) => search({ ...args, groupByConversation: true });
const batch = (searchQuery) =>
  run('export', { target: 'messages', searchQuery, outputDir: os.tmpdir() });

function mailbox(rows, options) {
  const fake = makeGraph(rows, options);
  graph.callGraphAPIPaginated.mockImplementation(fake);
  graph.callGraphAPI.mockImplementation((t, method, path, _body, params) =>
    fake(t, method, path, params, params.$top)
  );
  return fake.calls;
}

const dates = {
  receivedAfter: '2026-03-02',
  receivedBefore: '2026-03-02 09:00:00.123456789',
};
const filter =
  'receivedDateTime ge 2026-03-01T13:00:00.000Z and receivedDateTime le 2026-03-01T22:00:00.124Z';
const clauses =
  'received>=2026-03-01T12:59:58Z AND received<=2026-03-01T22:00:02Z';

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['list', search, {}],
  ['from', search, { from: 'alice' }],
  ['subject', search, { subject: 'invoice' }],
  ['to', search, { to: 'me' }],
  ['grouped', grouped, {}],
  ['export', batch, {}],
])('%s uses the same window', async (_name, call, terms) => {
  const calls = mailbox([], { lambdaOk: true });
  expect((await call({ ...terms, ...dates })).isError).toBe(false);
  expect(calls[0].$filter).toContain(filter);
});

test.each([{ query: 'invoice' }, { to: 'me' }])(
  'the local check for %j keeps only the exact window',
  async (terms) => {
    const rows = ['12:59:59', '13:00:00', '22:00:00.124', '22:00:01'].map(
      (time, i) =>
        msg({
          id: `hit${i}`,
          date: `2026-03-01T${time}Z`,
          body: 'invoice',
        })
    );
    const calls = mailbox(rows);
    const { text, meta } = await search({ ...terms, ...dates });
    if (terms.query) {
      expect(calls[0].$search).toBe(`"(invoice) AND ${clauses}"`);
    }
    expect(meta.returned).toBe(2);
    expect(text).toContain('hit1');
    expect(text).toContain('hit2');
  }
);

test('a date typed inside an expression goes to Graph unchanged', async () => {
  const calls = mailbox([]);
  const searchExpression = 'invoice AND received>=2026-03-02';
  await search({ searchExpression });
  expect(calls[0].$search).toBe(`"${searchExpression}"`);
});

test('body advice round trips as one raw expression even on a miss', async () => {
  const rows = Array.from({ length: 250 }, () =>
    msg({ date: '2026-03-03T00:00:00Z', body: 'invoice' })
  );
  mailbox(rows, { noReceived: true });
  const { text } = await search({ query: 'invoice', ...dates });
  const example = text.match(/`(<words> AND [^`]+)`/)?.[1];
  expect(example).toBe(`<words> AND ${clauses}`);
  const calls = mailbox([]);
  const searchExpression = example.replace('<words>', 'invoice');
  const { meta } = await search({ searchExpression });
  expect(calls).toHaveLength(1);
  expect(calls[0].$search).toBe(`"${searchExpression}"`);
  expect(meta.searchMetadata.finalStrategy).toBe('raw-kql');
});

test.each([false, true])(
  'ignored dates use the same expression with or without matches %#',
  async (match) => {
    mailbox(match ? [msg({ body: 'invoice' })] : []);
    const { text, meta } = await search({
      searchExpression: 'invoice',
      ...dates,
    });
    expect(meta.searchMetadata.droppedFilters).toEqual(Object.keys(dates));
    expect(text).toContain(`invoice AND ${clauses}`);
  }
);

test.each([search, grouped, batch])(
  'unknown zone before sign-in %#',
  async (call) => {
    config.DEFAULT_TIMEZONE = 'Melbourne';
    const calls = mailbox([]);
    const { isError, text } = await call({
      receivedBefore: dates.receivedBefore,
    });
    expect(isError).toBe(true);
    expect(text).toContain('receivedBefore');
    expect(text).toContain('OUTLOOK_DEFAULT_TIMEZONE is "Melbourne"');
    expect(text).toMatch(/Next step: .*Australia\/Melbourne.*`Z` or an offset/);
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  }
);

test('cut and escape an unknown zone, even for an open end', async () => {
  config.DEFAULT_TIMEZONE = `bad\n<img>${'x'.repeat(500)}`;
  mailbox([]);
  const { text } = await search({ receivedAfter: '0001' });
  expect(text).toContain('bad &lt;img>');
  expect(text).not.toContain('x'.repeat(50));
});

test('explicit zones still work with a bad setting', async () => {
  config.DEFAULT_TIMEZONE = 'Melbourne';
  const calls = mailbox([]);
  await search({
    receivedAfter: '2026-03-02 00:00+1100',
    receivedBefore: '2026-03-01T22:00:00.123456789Z',
  });
  expect(calls[0].$filter).toBe(filter);
});

test.each(['UTC', 'America/Los_Angeles', 'Australia/Melbourne'])(
  'the server zone %s cannot change the bounds',
  (TZ) => {
    const script = `
      const config = require('./config');
      config.USE_TEST_MODE = true;
      require('./auth').tokenStorage.getValidAccessToken = async () => 't';
      const calls = [];
      require('./utils/mock-data').simulateGraphAPIResponse = (_, path, body, p) => {
        calls.push(p.$search || p.$filter);
        return {value: []};
      };
      const dispatch = require('./request-handler').createRequestHandler(require('./tools').TOOLS);
      async function search(args) {
        const result = await dispatch({method:'tools/call', params:{name:'search-emails', arguments:args}});
        if (result.isError) throw new Error(result.content[0].text);
        return calls.splice(0)[0];
      }
      (async () => {
        const dates = JSON.parse(process.argv[1]);
        const sent = [await search(dates), await search({...dates, query:'invoice'})];
        require('fs').writeFileSync(process.argv[2], JSON.stringify(sent));
      })();
    `;
    const file = join(os.tmpdir(), 'bounds.json');
    execFileSync(
      process.execPath,
      ['-e', script, JSON.stringify(dates), file],
      {
        env: {
          TZ,
          HOME: os.tmpdir(),
          OUTLOOK_DEFAULT_TIMEZONE: 'Australia/Melbourne',
        },
        stdio: 'inherit',
      }
    );
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([
      filter,
      `"(invoice) AND ${clauses}"`,
    ]);
  },
  60_000
);

test.each([
  ['Australia/Melbourne', '2026', '2025-12-31T13:00:00'],
  ['Australia/Melbourne', '2026-03', '2026-02-28T13:00:00'],
  ['Australia/Melbourne', '2026-03-02', '2026-03-01T13:00:00'],
  ['America/Los_Angeles', '2026', '2026-01-01T08:00:00'],
  ['America/Los_Angeles', '2026-07', '2026-07-01T07:00:00'],
  ['America/Los_Angeles', '2026-03-02', '2026-03-02T08:00:00'],
  ['America/Havana', '2026-11-01', '2026-11-01T04:00:00'],
  ['America/Santiago', '2026-09-06', '2026-09-06T04:00:00'],
  ['Australia/Melbourne', '0001', '0001-01-01T00:00:00'],
  ['Australia/Melbourne', '1900', '1899-12-31T14:00:00'],
  ['UTC', '0050-01-01 10:00', '0050-01-01T10:00:00'],
])('%s starts %s at the first instant', async (zone, value, utc) => {
  config.DEFAULT_TIMEZONE = zone;
  const calls = mailbox([]);
  await search({ receivedAfter: value, receivedBefore: value });
  expect(calls[0].$filter).toBe(
    `receivedDateTime ge ${utc}.000Z and receivedDateTime le ${utc}.999Z`
  );
});

test.each([
  [
    'Australia/Melbourne',
    '2026-04-05T02:30',
    '2026-04-04T15:30',
    '2026-04-04T16:30',
  ],
  [
    'America/Havana',
    '2026-11-01T00:00',
    '2026-11-01T04:00',
    '2026-11-01T05:00',
  ],
])('%s covers both occurrences of %s', async (zone, wall, first, last) => {
  config.DEFAULT_TIMEZONE = zone;
  const calls = mailbox([]);
  await search({ receivedAfter: wall, receivedBefore: wall });
  expect(calls[0].$filter).toBe(
    `receivedDateTime ge ${first}:00.000Z and receivedDateTime le ${last}:00.999Z`
  );
});

test('a skipped time cannot move past a later time', async () => {
  const calls = mailbox([]);
  await search({
    receivedAfter: '2026-10-04T02:45',
    receivedBefore: '2026-10-04T03:05',
  });
  expect(calls[0].$filter).toBe(
    'receivedDateTime ge 2026-10-03T16:00:00.000Z and receivedDateTime le 2026-10-03T16:05:00.999Z'
  );
});

test.each(['America/Los_Angeles', 'UTC'])(
  'the last fraction of 9999 in %s stays in range',
  async (zone) => {
    config.DEFAULT_TIMEZONE = zone;
    const calls = mailbox([]);
    await search({ receivedBefore: '9999-12-31T23:59:59.999999999' });
    expect(calls[0].$filter).toContain('le 9999-12-31T23:59:59.999Z');
  }
);

test('the paging time in text and metadata repeats the last second', async () => {
  const calls = mailbox(
    [0, 1, 2].map((n) => msg({ date: `2026-03-01T14:00:0${n}Z` }))
  );
  const { text, meta } = await search({
    receivedAfter: dates.receivedAfter,
    count: 2,
  });
  const receivedBefore = meta.nextReceivedBefore;
  expect(receivedBefore).toBe('2026-03-01T14:00:01Z');
  expect(text).toContain(`receivedBefore: "${receivedBefore}"`);
  await search({ receivedBefore });
  expect(calls.at(-1).$filter).toContain('le 2026-03-01T14:00:01.999Z');
});

test('fractions inside the same gap cannot reverse the bounds', async () => {
  const calls = mailbox([]);
  await search({
    receivedAfter: '2026-10-04T02:10:00.900',
    receivedBefore: '2026-10-04T02:20:00.100',
  });
  expect(calls[0].$filter).toBe(
    'receivedDateTime ge 2026-10-03T16:00:00.000Z and receivedDateTime le 2026-10-03T16:00:00.999Z'
  );
});
