/**
 * #436: the local scan says it stopped at its limit only when a message
 * beyond the limit was really seen. End to end through the real paging
 * client: dispatcher → search-emails → callGraphAPIPaginated → a fake HTTPS
 * server that pages as Graph does. A full page carries a nextLink even when
 * nothing is left (#486), so neither the row count nor the link proves that
 * older mail exists.
 */
const https = require('https');
const { EventEmitter } = require('events');

jest.mock('https');

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { msg, day } = require('../helpers/fake-graph');

const call = createRequestHandler(TOOLS);
const originalEndpoint = config.GRAPH_API_ENDPOINT;
const originalTestMode = config.USE_TEST_MODE;

/** Messages d0 (oldest) to d(n-1), one a day, all to me. */
const box = (n) =>
  Array.from({ length: n }, (_, i) =>
    msg({ id: `d${i}`, date: day(i), subject: `Note ${i}` })
  );

let requests;
/**
 * Serve `mailbox` newest first. The recipient filter is refused, as on
 * personal accounts. `stopAfter`: from that many rows on, every page is empty
 * and links to itself, so the client stops early.
 */
function serve(mailbox, { stopAfter } = {}) {
  requests = [];
  https.request.mockImplementation((url, _options, callback) => {
    const query = new URL(String(url)).searchParams;
    requests.push(query);
    const filter = query.get('$filter') || '';
    let status = 200;
    let body;
    if (/toRecipients/.test(filter)) {
      status = 400;
      body = { error: { code: 'ErrorInvalidUrlQueryFilter', message: 'x' } };
    } else {
      const from = (/receivedDateTime ge (\S+)/.exec(filter) || [])[1];
      const rows = mailbox
        .filter((m) => !from || m.receivedDateTime >= from)
        .sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime));
      const top = Number(query.get('$top'));
      const skip = Number(query.get('$skip') || 0);
      const next = new URLSearchParams(query);
      const stopped = stopAfter !== undefined && skip >= stopAfter;
      const value = stopped ? [] : rows.slice(skip, skip + top);
      next.set('$skip', String(skip + value.length));
      body = {
        value,
        // On from any full page, whether or not rows are left (#486).
        ...((stopped || value.length === top) && {
          '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?${next}`,
        }),
      };
    }
    const req = new EventEmitter();
    Object.assign(req, {
      write: jest.fn(),
      end: jest.fn(),
      setTimeout: jest.fn(),
      destroy: jest.fn(),
    });
    const res = new EventEmitter();
    Object.assign(res, {
      statusCode: status,
      headers: {},
      setEncoding: jest.fn(),
    });
    process.nextTick(() => {
      callback(res);
      res.emit('data', JSON.stringify(body));
      res.emit('end');
    });
    return req;
  });
}

async function search(args) {
  const result = await call({
    method: 'tools/call',
    params: {
      name: 'search-emails',
      arguments: { searchAllFolders: true, count: 5, ...args },
    },
    id: 1,
  });
  expect(result.isError).toBeUndefined();
  return {
    text: result.content[0].text,
    meta: result._meta.searchMetadata,
    // Every request after the refused recipient filter.
    scanRequests: requests.length - 1,
  };
}

const AT_LIMIT = 'the scan stopped at its limit of 500';
const NOBODY = { to: 'nobody-here' };
const ME = { to: 'me@live.com' };

beforeAll(() => {
  config.GRAPH_API_ENDPOINT = 'https://graph.microsoft.com/v1.0/';
  config.USE_TEST_MODE = false;
});
afterAll(() => {
  config.GRAPH_API_ENDPOINT = originalEndpoint;
  config.USE_TEST_MODE = originalTestMode;
});
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('a mailbox around the scan limit (#436)', () => {
  test.each([499, 500])(
    '%i messages, no match: all were checked, and nothing says otherwise',
    async (n) => {
      serve(box(n));
      const { text, meta, scanRequests } = await search(NOBODY);

      expect(meta.candidatesScanned).toBe(n);
      expect(meta.truncated).toBe(false);
      expect(meta.partialCoverage).toBeUndefined();
      expect(text).toContain(`all ${n} messages were checked, and none`);
      expect(text).not.toContain(AT_LIMIT);
      expect(text).not.toContain('may still exist');
      expect(scanRequests).toBe(10);
    }
  );

  test.each([499, 500])('%i messages, with matches: no note', async (n) => {
    serve(box(n));
    const { text, meta } = await search(ME);

    expect(meta.truncated).toBe(false);
    expect(text).not.toContain('Partial coverage');
    expect(text).not.toContain(AT_LIMIT);
  });

  // 510 is where the last page the scan reads is exactly full.
  test.each([501, 509, 510, 511, 700])(
    '%i messages: the limit was hit, and 500 were checked, in no more requests',
    async (n) => {
      serve(box(n));
      const { text, meta, scanRequests } = await search(NOBODY);

      expect(meta.candidatesScanned).toBe(500);
      expect(meta.truncated).toBe(true);
      expect(text).toContain(AT_LIMIT);
      expect(text).toContain('may still exist');
      expect(text).not.toContain('none matched');
      expect(scanRequests).toBe(10);
    }
  );

  test('a match one past the limit is not returned as if it were checked', async () => {
    const mailbox = box(501);
    mailbox[0].toRecipients[0].emailAddress.address = 'x@empresio.com';
    serve(mailbox);
    const { text, meta } = await search({ to: 'empresio' });

    expect(meta.candidatesScanned).toBe(500);
    expect(text).toContain('No emails found');
    expect(text).toContain(AT_LIMIT);
  });

  test.each([
    [500, false],
    [501, true],
  ])('a date window holding %i messages', async (n, truncated) => {
    serve(box(800));
    const { text, meta } = await search({
      ...NOBODY,
      receivedAfter: day(800 - n),
    });

    expect(meta.candidatesScanned).toBe(500);
    expect(meta.truncated).toBe(truncated);
    expect(text.includes(AT_LIMIT)).toBe(truncated);
    expect(text.includes('every message in the date window was checked')).toBe(
      !truncated
    );
  });
});

describe('Graph stops paging early: that note, not the limit (#436)', () => {
  test('part-way through', async () => {
    serve(box(700), { stopAfter: 100 });
    const { text, meta } = await search(NOBODY);

    expect(meta.truncated).toBe(false);
    expect(meta.partialCoverage).toBe(true);
    expect(text).toContain('where Graph stopped returning pages');
    expect(text).not.toContain(AT_LIMIT);
    expect(text).not.toContain('none matched');
  });
});
