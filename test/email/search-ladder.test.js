/**
 * The search ladder against a fake Graph that enforces the rules measured on a
 * personal mailbox (test/helpers/fake-graph.js): a request that breaks one is
 * rejected, as it would be live. Covers the error paths: what each kind of
 * failure does at each step, and that a failure is never reported as "nothing
 * matches" or as a filtered result.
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

// 3,000 messages, one a day from 2015-01-01. "Invoice" in every third subject
// and in every seventh body; `to` empresio only on days 100–160 (old mail);
// from Bob every fifth; unread every eleventh; an attachment every thirteenth.
const BOX = Array.from({ length: 3000 }, (_, i) =>
  msg({
    id: `d${i}`,
    date: day(i),
    subject: i % 3 === 0 ? `Invoice ${i}` : `Note ${i}`,
    body: i % 7 === 0 ? 'please see invoice attached' : 'nothing here',
    from: i % 5 === 0 ? 'bob@corp.com' : 'alice@example.com',
    fromName: i % 5 === 0 ? 'Bob' : 'Alice',
    to: i >= 100 && i <= 160 ? 'x@empresio.com' : 'me@live.com',
    isRead: i % 11 !== 0,
    att: i % 13 === 0,
  })
);

const DEFINITIVE = 'no message in this mailbox matches';
const graphError = (status, code, message = 'x') =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${message}"}}`
    ),
    { status, graphCode: code }
  );

let graph;
async function run(args, opts = {}, box = BOX) {
  graph = makeGraph(box, opts);
  callGraphAPIPaginated.mockImplementation(graph);
  const result = await handleSearchEmails({ searchAllFolders: true, ...args });
  const text = result.content[0].text;
  return {
    result,
    text,
    meta: result._meta?.searchMetadata || {},
    ids: [...text.matchAll(/ID: `?(d\d+|[a-z]+-\d+)/g)].map((m) => m[1]),
    calls: graph.calls,
  };
}
/** Fail request number `n` (0-based) with `error`. */
const failAt = (n, error) => ({ fail: (i) => (i === n ? error : null) });
/** Fail every request matching `test(params, endpoint)`. */
const failWhen = (test, error) => ({
  fail: (_i, params, endpoint) => (test(params, endpoint) ? error : null),
});
const isScan = (p) => p.$orderby && !/contains\(|from\//.test(p.$filter || '');
// Graph refuses the date window inside `$search` (#339), so a `query` pages
// for it: the newest rows first, whether or not they are in the window.
const PAGED = { noReceived: true };
const isNextPage = (_p, endpoint) => String(endpoint).startsWith('http');

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  resolveFolderPath.mockResolvedValue('me/mailFolders/inbox/messages');
});
afterEach(() => {
  console.error.mockRestore();
});

describe('success paths obey Graph’s rules (controls)', () => {
  test.each([
    [{ subject: 'invoice', count: 50 }],
    [{ subject: 'invoice', receivedBefore: day(500), count: 10 }],
    [{ from: 'bob', count: 25 }],
    [{ from: 'bob@corp.com', subject: 'invoice', unreadOnly: true }],
    [{ unreadOnly: true }],
    [{ hasAttachments: true, receivedAfter: day(2900) }],
    [{ query: 'invoice', count: 50 }],
    [{ query: 'invoice', receivedBefore: day(1000), count: 50 }],
    [{ query: 'invoice', from: 'bob', count: 50 }],
    [{ to: 'me@live.com', count: 10 }],
    [{ searchExpression: 'invoice attached' }],
    [{ searchExpression: 'from:bob@corp.com', receivedAfter: day(2900) }],
  ])('%j: only the known refusals are rejected, newest first', async (args) => {
    const { result, calls, text } = await run(args);

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBeGreaterThan(0);
    // No request put $search beside another parameter or sorted a filter
    // that receivedDateTime doesn't lead: the fake would have refused it and
    // the ladder would have marked nothing, so check the requests directly.
    for (const call of calls) {
      if (call.$search) {
        expect(call.$filter).toBeUndefined();
        expect(call.$orderby).toBeUndefined();
      }
      if (call.$orderby && call.$filter) {
        expect(call.$filter).toMatch(/^receivedDateTime /);
      }
    }
    const days = [...text.matchAll(/ID: `?d(\d+)/g)].map((m) => Number(m[1]));
    expect(days).toEqual([...days].sort((a, b) => b - a));
    expect(result._meta.searchMetadata.incomplete).toBeUndefined();
  });
});

describe('local narrowing over old mail (N1), with paging and the sort rule enforced', () => {
  const oldMatches = (ids) =>
    ids.every((id) => {
      const n = Number(id.slice(1));
      return n >= 100 && n <= 160;
    });

  test.each([
    // The oldest 50 invoices reach day 147; the recipient is on days 100–160.
    [{ subject: 'invoice', to: 'empresio', count: 50 }],
    [
      {
        subject: 'invoice',
        to: 'empresio',
        receivedBefore: day(400),
        count: 50,
      },
    ],
    [{ query: 'invoice', to: 'empresio', receivedBefore: day(400), count: 25 }],
  ])('%j finds the old mail', async (args) => {
    const { ids, result } = await run(args);

    expect(result._meta.returned).toBeGreaterThan(0);
    expect(oldMatches(ids)).toBe(true);
  });

  test('a match in the middle, beyond both pages and the scan, is not claimed absent', async () => {
    // Recipient matches only on days 1400–1420: not among the 500 newest
    // messages, nor the newest or oldest 25 invoices.
    const box = BOX.map((m, i) => ({
      ...m,
      toRecipients: [
        {
          emailAddress: {
            name: 'X',
            address: i >= 1400 && i <= 1420 ? 'x@midcorp.com' : 'me@live.com',
          },
        },
      ],
    }));

    const { result, text, meta } = await run(
      { subject: 'invoice', to: 'midcorp', count: 25 },
      {},
      box
    );

    expect(result._meta.returned).toBe(0);
    expect(text).not.toContain(DEFINITIVE);
    expect(text).toContain('the newest and the oldest');
    expect(text).toContain('`receivedAfter` and `receivedBefore`');
    expect(text).toContain('applied locally to 50 messages');
    expect(meta.filterApplied).toBe(false);
  });

  test('following that advice finds it', async () => {
    const box = BOX.map((m, i) => ({
      ...m,
      toRecipients: [
        {
          emailAddress: {
            name: 'X',
            address: i >= 1400 && i <= 1420 ? 'x@midcorp.com' : 'me@live.com',
          },
        },
      ],
    }));

    const { result } = await run(
      {
        subject: 'invoice',
        to: 'midcorp',
        receivedAfter: day(1390),
        receivedBefore: day(1430),
        count: 25,
      },
      {},
      box
    );

    expect(result._meta.returned).toBe(7);
  });
});

// What each kind of failure means, stated here by status and Graph error
// code, independently of how the implementation recognises them.
const REFUSALS = [
  ['400 InefficientFilter', graphError(400, 'InefficientFilter')],
  [
    '400 ErrorInvalidUrlQueryFilter',
    graphError(400, 'ErrorInvalidUrlQueryFilter'),
  ],
  ['400 SearchWithFilter', graphError(400, 'SearchWithFilter')],
  ['400 SearchWithOrderBy', graphError(400, 'SearchWithOrderBy')],
  [
    '400 BadRequest syntax error',
    graphError(400, 'BadRequest', "Syntax error: character ':' is not valid"),
  ],
];
const FAILURES = [
  ['400 with an unknown code', graphError(400, 'ErrorSomethingNew')],
  ['404 ErrorItemNotFound', graphError(404, 'ErrorItemNotFound')],
  ['429 throttled', graphError(429, 'ApplicationThrottled')],
  ['500', graphError(500, 'InternalServerError')],
  ['502', graphError(502, 'UnknownError')],
  ['503', graphError(503, 'ServiceUnavailable')],
  [
    'a timeout',
    Object.assign(new Error('Request timed out after 60000 ms'), {
      code: 'ETIMEDOUT',
    }),
  ],
  [
    'a network error',
    Object.assign(new Error('Network error during API call: read ECONNRESET'), {
      code: 'ECONNRESET',
    }),
  ],
  [
    'an unreadable response',
    new Error('Error parsing API response: Unexpected end of JSON input'),
  ],
  ['an error nobody has seen before', new Error('something entirely new')],
];

/**
 * The next step a search where nothing succeeded should give, by the
 * failure's status (#413 follow-up): retry advice only for what may pass.
 */
function expectedNextStep(error) {
  if (error.status === 400) return /check the search parameters/;
  if (error.status === 404) return /`folders` action=list/;
  return /often temporary/;
}

describe('a refusal is an answer; anything else leaves the search incomplete', () => {
  // Refused at every step with no local scan: Graph answered, but nothing
  // was searched, so it is an error too (#413, live F1).
  test.each(REFUSALS)(
    '%s on every filter request: nothing was searched, so an error',
    async (_n, error) => {
      const { text, result } = await run(
        { subject: 'zzzqqq' },
        failWhen((p) => Boolean(p.$filter), error)
      );

      expect(result.isError).toBe(true);
      expect(text).toContain('refused every form of this search');
      expect(text).not.toContain(DEFINITIVE);
      expect(text).not.toContain('No emails found');
    }
  );

  test.each(REFUSALS)(
    '%s, then a request that answers with nothing: the definitive wording stands',
    async (_n, error) => {
      const { text, meta, result } = await run(
        { subject: 'zzzqqq' },
        failAt(0, error)
      );

      expect(result.isError).toBeUndefined();
      expect(result._meta.returned).toBe(0);
      expect(meta.incomplete).toBeUndefined();
      expect(text).toContain(DEFINITIVE);
    }
  );

  // Nothing was searched, so it is an error, not "nothing matches" (#413).
  test.each(FAILURES)(
    '%s on every request: an error, not "nothing matches"',
    async (_n, error) => {
      const { text, result } = await run(
        { subject: 'zzzqqq' },
        {
          fail: () => error,
        }
      );

      expect(result.isError).toBe(true);
      expect(text).toContain("Couldn't search the mailbox");
      expect(text).toMatch(expectedNextStep(error));
      expect(text).not.toContain(DEFINITIVE);
      expect(text).not.toContain('No emails found');
    }
  );

  // The same failure at each place a request is made, after an earlier
  // request answered (a failure before any answer stops the ladder, #419).
  test.each([
    [
      'the single-term step after the combined one answered',
      { from: 'bob', subject: 'zzzqqq' },
      failAt(1, graphError(502, 'UnknownError')),
    ],
    [
      'a single-term step',
      { subject: 'zzzqqq', to: 'empresio' },
      failWhen(
        (p) =>
          /^receivedDateTime .*contains\(subject/.test(p.$filter || '') &&
          !/toRecipients/.test(p.$filter),
        graphError(502, 'UnknownError')
      ),
    ],
    [
      'the oldest page',
      { subject: 'invoice', to: 'nobody-at-all', count: 25 },
      failWhen(
        (p) => p.$orderby === 'receivedDateTime asc',
        graphError(502, 'UnknownError')
      ),
    ],
    [
      // `from` answers; with no step answering, it is an error (#413).
      'the local scan',
      { from: 'bob', to: 'nobody-at-all' },
      failWhen(isScan, graphError(502, 'UnknownError')),
    ],
    [
      'a $search follow-up page',
      { query: 'invoice', receivedBefore: day(100), count: 50 },
      { ...PAGED, ...failWhen(isNextPage, graphError(502, 'UnknownError')) },
    ],
  ])('502 at %s', async (_where, args, opts) => {
    const { text, meta } = await run(args, opts);

    expect(meta.incomplete).toBe(true);
    expect(text).not.toContain(DEFINITIVE);
    expect(text).toMatch(/a request to Microsoft Graph failed/i);
  });

  test('a failed $search follow-up page is not described as a window beyond paging', async () => {
    const { text, meta } = await run(
      { query: 'invoice', receivedBefore: day(100), count: 50 },
      { ...PAGED, ...failWhen(isNextPage, graphError(502, 'UnknownError')) }
    );

    expect(meta.incomplete).toBe(true);
    expect(meta.searchWindowUnreached).toBeUndefined();
    expect(text).not.toContain('beyond what `$search` paging can reach');
  });

  test('the failure line names the status and code, not the response body', async () => {
    const { text } = await run(
      { subject: 'zzzqqq' },
      {
        fail: () => graphError(503, 'ServiceUnavailable', 'secret detail'),
      }
    );

    expect(text).toContain('503 ServiceUnavailable');
    expect(text).not.toContain('secret detail');
  });
});

describe('401 and 403 are tool errors, not empty results', () => {
  const everyRequest = (error) => ({ fail: () => error });

  test.each([
    [{ subject: 'invoice' }],
    [{ query: 'invoice' }],
    [{ to: 'empresio' }],
    [{ unreadOnly: true }],
    [{ searchExpression: 'invoice OR note' }],
    [{ searchExpression: 'from:bob@corp.com' }],
    [{}],
  ])('403 on %j', async (args) => {
    const { result, text } = await run(
      args,
      everyRequest(graphError(403, 'ErrorAccessDenied', 'Access is denied.'))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain(
      'Microsoft Graph refused this search (403 ErrorAccessDenied)'
    );
    expect(text).toContain('Next step:');
    expect(text).toContain('`auth` with action=about');
    expect(text).not.toContain('No emails found');
  });

  test('403 on a shared mailbox names it and keeps the shared-mailbox causes', async () => {
    const { result, text } = await run(
      { subject: 'invoice', sharedMailbox: 'team@contoso.com' },
      everyRequest(graphError(403, 'ErrorAccessDenied'))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain(
      'Access denied to shared mailbox "team@contoso.com"'
    );
    expect(text).toContain("You don't have access to this shared mailbox");
    expect(text).toContain('The Mail.Read.Shared permission is not granted');
    expect(text).toContain('Next step:');
  });

  test.each([
    ['the client’s UNAUTHORIZED', new Error('UNAUTHORIZED')],
    ['a 401 status', graphError(401, 'InvalidAuthenticationToken')],
  ])('%s asks the caller to sign in', async (_n, error) => {
    const { result, text } = await run(
      { subject: 'invoice' },
      everyRequest(error)
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('Authentication required.');
    expect(text).toContain('action=authenticate');
  });

  test('a 403 part-way through a ladder still surfaces', async () => {
    const { result, text } = await run(
      { subject: 'invoice', to: 'empresio', count: 25 },
      failWhen(
        (p) => /^contains\(subject/.test(p.$filter || ''),
        graphError(403, 'ErrorAccessDenied')
      )
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('403 ErrorAccessDenied');
  });
});

describe('searchExpression failures', () => {
  // Nothing was searched, so it is an error (#413).
  test.each(FAILURES)(
    '%s: an error, not an empty result',
    async (_n, error) => {
      const { text, result } = await run(
        { searchExpression: 'invoice OR note' },
        { fail: () => error }
      );

      expect(result.isError).toBe(true);
      expect(text).toContain("Couldn't search the mailbox");
      expect(text).toMatch(expectedNextStep(error));
      expect(text).not.toContain(DEFINITIVE);
      expect(text).not.toContain('No emails found');
    }
  );

  test('a rejected expression says it was rejected, and why', async () => {
    const { text, meta } = await run(
      { searchExpression: 'invoice AND (note' },
      {
        fail: (_i, p) =>
          p.$search
            ? graphError(
                400,
                'BadRequest',
                "Syntax error: character '(' is not valid at position 12"
              )
            : null,
      }
    );

    expect(meta.finalStrategy).toBe('raw-kql-error');
    expect(text).toContain('Microsoft Graph rejected the `searchExpression`');
    expect(text).toContain(
      "Syntax error: character '(' is not valid at position 12"
    );
    expect(text).not.toContain(DEFINITIVE);
  });

  // #340: nothing was searched, so `_meta` must not read as an ordinary
  // empty result.
  test('a rejected expression is marked incomplete in _meta, with the same text', async () => {
    const { text, meta, result, calls } = await run(
      { searchExpression: 'invoice AND (note' },
      {
        fail: (_i, p) =>
          p.$search
            ? graphError(
                400,
                'BadRequest',
                "Syntax error: character '(' is not valid at position 12"
              )
            : null,
      }
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(0);
    expect(meta.incomplete).toBe(true);
    expect(meta.partialCoverage).toBe(true);
    expect(meta.filterApplied).toBe(false);
    expect(calls).toHaveLength(1);
    expect(text).toBe(
      'No emails found matching your filters in "all folders" (filters: searchExpression).\n\n' +
        '**Suggestions:**\n' +
        "- Microsoft Graph rejected the `searchExpression`, so nothing was searched: Syntax error: character '(' is not valid at position 12. Check the KQL (operators are upper-case, phrases need their own quotes) and try again\n" +
        '- `searchExpression` is a Graph `$search`: it matches whole words or their beginnings. The structured filters (`from`, `to`, `subject`) match substrings'
    );
  });

  // #417 (live F4): Graph's message already ended with a full stop.
  test.each([
    [
      "Syntax error: character '(' is not valid at position 12 in 'invoice AND (receipt'.",
      '.',
    ],
    ['Syntax error: unexpected end of input!', '!'],
  ])('a reason ending %j gets no second full stop', async (reason, end) => {
    const { text } = await run(
      { searchExpression: 'invoice AND (receipt' },
      {
        fail: (_i, p) =>
          p.$search ? graphError(400, 'BadRequest', reason) : null,
      }
    );

    expect(text).toContain(`so nothing was searched: ${reason} Check the KQL`);
    expect(text).not.toContain(`${end}. Check the KQL`);
  });

  test('a rejection with no reason from Graph is marked incomplete as well', async () => {
    const { text, meta } = await run(
      { searchExpression: 'invoice OR note' },
      { fail: () => graphError(400, 'SearchWithFilter', '') }
    );

    expect(meta.incomplete).toBe(true);
    expect(text).toContain(
      'Microsoft Graph rejected the `searchExpression`, so nothing was searched.'
    );
    expect(text).not.toMatch(/a request to Microsoft Graph failed/i);
  });

  test('a pure field-scoped expression: the rejected as-written request is not a failure', async () => {
    const { result, meta } = await run({
      searchExpression: 'from:bob@corp.com',
      count: 5,
    });

    expect(result._meta.returned).toBe(5);
    expect(meta.finalStrategy).toBe('raw-kql-translated');
    expect(meta.incomplete).toBeUndefined();
  });
});

describe('a boolean-only search never returns unfiltered mail', () => {
  test.each([
    ['a failure', graphError(502, 'UnknownError')],
    ['a refusal of both shapes', graphError(400, 'InefficientFilter')],
    ['an unknown error', new Error('something entirely new')],
  ])(
    '%s on the filter request is an error, not a listing',
    async (_n, error) => {
      const { result, text } = await run(
        { unreadOnly: true, count: 10 },
        failWhen((p) => Boolean(p.$filter), error)
      );

      expect(result.isError).toBe(true);
      expect(text).toContain('`unreadOnly`');
      expect(text).toContain('Next step:');
      expect(text).not.toContain('No search filters were applied');
      expect(result._meta).toBeUndefined();
    }
  );

  test('the same for a date window with hasAttachments', async () => {
    const { result, text } = await run(
      { hasAttachments: true, receivedAfter: day(2900) },
      failWhen((p) => Boolean(p.$filter), graphError(503, 'ServiceUnavailable'))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('`hasAttachments`');
    expect(text).toContain('`receivedAfter`');
  });

  test('the sorted request fails once and the unsorted retry answers: filtered, and marked', async () => {
    const { result, meta, ids } = await run(
      { unreadOnly: true, count: 10 },
      failWhen(
        (p) => Boolean(p.$filter && p.$orderby),
        graphError(400, 'InefficientFilter')
      )
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toHaveLength(10);
    expect(ids.every((id) => Number(id.slice(1)) % 11 === 0)).toBe(true);
    expect(meta.filterApplied).toBe(true);
  });

  test('a plain listing with no filters is still a listing (control)', async () => {
    const { result, meta } = await run({ count: 5 });

    expect(result._meta.returned).toBe(5);
    expect(result.isError).toBeUndefined();
    expect(meta.filterApplied).not.toBe(false);
  });
});

describe('when Graph refuses the sort', () => {
  test('the unsorted page answers once and is not called "the newest and the oldest"', async () => {
    const { text, calls, result } = await run(
      { subject: 'invoice', to: 'nobody-at-all', count: 25 },
      { noSort: true }
    );

    const subjectRequests = calls.filter(
      (c) =>
        /contains\(subject/.test(c.$filter || '') &&
        !/toRecipients/.test(c.$filter)
    );
    // One sorted attempt (refused) and one unsorted read; no second read.
    expect(subjectRequests.filter((c) => !c.$orderby)).toHaveLength(1);
    expect(result._meta.returned).toBe(0);
    expect(text).not.toContain('the newest and the oldest');
    expect(text).not.toContain(DEFINITIVE);
    expect(text).toContain('oldest first');
  });

  test('matches from the unsorted page are returned, in date order', async () => {
    const { ids, text } = await run(
      { subject: 'invoice', to: 'me@live.com', count: 10 },
      { noSort: true }
    );

    expect(ids).toHaveLength(10);
    expect(text).not.toContain('the newest and the oldest');
  });
});

// #342: a page that came from an unsorted request is in date order, and the
// advice with it does not assume it holds the newest matches.
describe('a page from an unsorted request (#342)', () => {
  // The start of any advice to page back by date (#530)
  const PAGE_BACK = '`receivedBefore: "';
  const NEW_FOOTER =
    '_There may be more emails. Graph refused to sort this search, so the ones shown are in date order but may not be the newest matches (an unsorted request usually returns the oldest). To see any others, raise `count` (up to 50) or set `receivedAfter`/`receivedBefore` around the dates you want._';
  const newestFirst = (ids) =>
    [...ids].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
  const sortRefused = failWhen(
    (p) => Boolean(p.$filter && p.$orderby),
    graphError(400, 'InefficientFilter')
  );

  test('single-term step: the footer does not say to page back from the oldest date shown', async () => {
    const { ids, text, meta, calls, result } = await run(
      { subject: 'invoice', count: 10 },
      { noSort: true }
    );

    // The ten oldest invoices (every third day from day 0), newest first.
    expect(ids).toEqual([
      'd27',
      'd24',
      'd21',
      'd18',
      'd15',
      'd12',
      'd9',
      'd6',
      'd3',
      'd0',
    ]);
    expect(result._meta.hasMore).toBe(true);
    expect(meta.sortRefused).toBe(true);
    expect(text).toContain(NEW_FOOTER);
    expect(text).not.toContain(PAGE_BACK);
    // Two refused sorted requests and the one unsorted read, as before.
    expect(calls.map((c) => Boolean(c.$orderby))).toEqual([true, true, false]);
  });

  test('single-term step at count 50: no advice to raise count', async () => {
    const { text } = await run(
      { subject: 'invoice', count: 50 },
      { noSort: true }
    );

    expect(text).toContain('Graph refused to sort this search');
    expect(text).not.toContain('raise `count`');
    expect(text).not.toContain(PAGE_BACK);
  });

  test('single-term step, narrowed locally: the same footer', async () => {
    const { text, meta } = await run(
      { subject: 'invoice', to: 'me@live.com', count: 10 },
      { noSort: true }
    );

    expect(meta.sortRefused).toBe(true);
    // The scan it was merged with matched more than ten: more were seen (#486).
    expect(text).toContain(
      NEW_FOOTER.replace(
        'There may be more emails.',
        'More emails available.'
      ).replace('any others', 'the rest')
    );
    expect(text).not.toContain(PAGE_BACK);
  });

  test('every match fits on the page: in order, with no footer', async () => {
    const { ids, text, meta, result } = await run(
      { subject: 'Invoice 30', count: 10 },
      { noSort: true }
    );

    expect(ids).toEqual(['d309', 'd306', 'd303', 'd300', 'd30']);
    expect(result._meta.hasMore).toBe(false);
    expect(meta.sortRefused).toBe(true);
    expect(text).not.toMatch(/more emails/i);
  });

  test('boolean step: the unsorted retry is put in date order, and says so', async () => {
    const { ids, text, meta, calls, result } = await run(
      { hasAttachments: true, count: 10 },
      sortRefused
    );

    // Graph's unsorted page is its ten oldest (every thirteenth day).
    expect(ids).toHaveLength(10);
    expect(ids).toEqual(newestFirst(ids));
    expect(ids[9]).toBe('d0');
    expect(result.isError).toBeUndefined();
    expect(meta.finalStrategy).toBe('boolean-filters-only');
    expect(meta.filterApplied).toBe(true);
    expect(meta.sortRefused).toBe(true);
    expect(text).toContain(NEW_FOOTER);
    expect(text).not.toContain(PAGE_BACK);
    // The sorted request and its one retry: nothing added.
    expect(calls.map((c) => Boolean(c.$orderby))).toEqual([true, false]);
  });

  test('boolean step with a date window: still in date order', async () => {
    const { ids, meta } = await run(
      { unreadOnly: true, receivedAfter: day(1000), count: 25 },
      sortRefused
    );

    expect(ids).toHaveLength(25);
    expect(ids).toEqual(newestFirst(ids));
    expect(meta.sortRefused).toBe(true);
  });

  test('boolean step that finds nothing after the retry: "oldest first", not "newest first"', async () => {
    const { text, result } = await run(
      { subject: 'no such subject', unreadOnly: true, count: 10 },
      { noSort: true }
    );

    expect(result._meta.returned).toBe(0);
    expect(text).toContain('oldest first (Graph refused to sort them)');
    expect(text).not.toContain('newest first, so an older match');
    expect(text).not.toContain(DEFINITIVE);
  });

  test.each([
    [{ subject: 'invoice', count: 10 }],
    [{ hasAttachments: true, count: 10 }],
    [{ unreadOnly: true, receivedAfter: day(1000), count: 25 }],
    [{ from: 'bob@corp.com', count: 10 }],
  ])(
    '%j sorted by Graph: the footer and _meta are unchanged (control)',
    async (args) => {
      const { ids, text, meta, calls } = await run(args);

      expect(ids).toEqual(newestFirst(ids));
      expect(meta.sortRefused).toBeUndefined();
      const oldest = day(Number(ids.at(-1).slice(1))).replace('.000Z', 'Z');
      expect(text).toContain(
        `_There may be more emails. To see any, raise \`count\` (up to 50) or for older mail, set \`receivedBefore: "${oldest}"\` (UTC; that second is included, so the last email may appear again)._`
      );
      expect(calls).toHaveLength(1);
    }
  );
});

// #435: where Graph accepts the recipient filter (Microsoft 365), `to` goes out
// without a sort, so the page is Graph's choice of matches. Only the fake Graph
// can show it here: personal accounts refuse the filter, and the order a real
// tenant returns has not been measured (#334).
describe('a `to` search Graph answers itself is unsorted, and says so (#435)', () => {
  // The start of any advice to page back by date (#530)
  const PAGE_BACK = '`receivedBefore: "';
  const footer = (raise, rest = 'any others') =>
    `A search by recipient (\`to\`) is not sorted by Graph, so the ones shown are in date order but may not be the newest matches. To see ${rest}, ${raise}set \`receivedAfter\`/\`receivedBefore\` around the dates you want._`;
  const RAISE = 'raise `count` (up to 50) or ';
  const M365 = { lambdaOk: true };
  const isLambda = (p) => /toRecipients\/any/.test(p.$filter || '');
  /** d`from` down to d`to`, every `step` days. */
  const down = (from, to, step = 1) =>
    Array.from(
      { length: Math.floor((from - to) / step) + 1 },
      (_, i) => `d${from - i * step}`
    );
  const newestFirst = (ids) =>
    [...ids].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));

  /** In date order, marked, with honest advice. */
  function expectUnsorted({ result, text, meta, ids }, raise = RAISE, rest) {
    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(newestFirst(ids));
    expect(meta.unsorted).toBe(true);
    // Graph was never asked to sort, so it refused nothing.
    expect(meta.sortRefused).toBeUndefined();
    expect(text).not.toContain('refused to sort');
    expect(result._meta.hasMore).toBe(true);
    expect(text).toContain(footer(raise, rest));
    expect(text).not.toContain(PAGE_BACK);
  }

  test('the issue: 61 matches, count 10, no advice that would skip the 51 newer ones', async () => {
    const out = await run({ to: 'empresio', count: 10 }, M365);

    expectUnsorted(out);
    expect(out.ids).toEqual(down(109, 100));
    expect(out.meta.finalStrategy).toBe('combined-search');
    expect(out.calls).toHaveLength(1);
  });

  test('count 50: no advice to raise count', async () => {
    const out = await run({ to: 'empresio', count: 50 }, M365);

    expectUnsorted(out, '');
    expect(out.ids).toEqual(down(149, 100));
  });

  test('a tenant that returns the newest first gets the same careful wording', async () => {
    const out = await run(
      { to: 'empresio', count: 10 },
      { ...M365, unsortedNewest: true }
    );

    expectUnsorted(out);
    expect(out.ids).toEqual(down(160, 151));
  });

  test.each([
    [{ subject: 'invoice' }, down(129, 102, 3)],
    [{ from: 'bob@corp.com' }, down(145, 100, 5)],
    [{ unreadOnly: true }, null],
    [{ receivedAfter: day(120) }, down(129, 120)],
  ])('to with %j: in date order and marked', async (extra, expected) => {
    const args = { to: 'empresio', count: expected ? 10 : 3, ...extra };
    const out = await run(args, M365);

    expectUnsorted(out);
    if (expected) expect(out.ids).toEqual(expected);
  });

  test('every match fits: newest first, and nothing more is claimed', async () => {
    const { ids, text, result, meta } = await run(
      { to: 'empresio', receivedAfter: day(150), count: 25 },
      M365
    );

    expect(ids).toEqual(down(160, 150));
    expect(result._meta.hasMore).toBe(false);
    expect(meta.unsorted).toBe(true);
    expect(text).not.toContain('may not be the newest');
  });

  test('a read of several short pages is put in order as a whole', async () => {
    // Two matches to a page: the client follows the links itself.
    const inner = makeGraph(BOX, M365);
    callGraphAPIPaginated.mockImplementation(async (t, m, e, p, max) => {
      const value = [];
      let page = await inner(t, m, e, { ...p, $top: 2 }, 2);
      value.push(...page.value);
      while (page['@odata.nextLink'] && value.length < max) {
        page = await inner(t, m, page['@odata.nextLink'], {}, 2);
        value.push(...page.value);
      }
      return { ...page, value };
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      to: 'empresio',
      count: 10,
    });
    const text = result.content[0].text;
    const ids = [...text.matchAll(/ID: `?(d\d+)/g)].map((x) => x[1]);

    expect(ids).toEqual(down(109, 100));
    expect(text).toContain(footer(RAISE));
  });

  test('to + query, matched locally: ordered over every page read, not page by page', async () => {
    // Bob is every fifth message, so ten to a page of 50 and all 13 need two.
    const out = await run({ to: 'empresio', query: 'bob', count: 12 }, M365);

    // The thirteenth match was read, so there really is more (#486).
    expectUnsorted(out, RAISE, 'the rest');
    expect(out.meta.finalStrategy).toBe('combined-search');
    expect(out.ids).toEqual(down(160, 105, 5));
  });

  test('to + query stopped at the read cap: order and marker kept, no "raise `count`"', async () => {
    const out = await run({ to: 'me@live.com', query: 'bob', count: 50 }, M365);

    expectUnsorted(out, '');
  });

  test('to + subject, nothing found and no local scan: not called "newest first"', async () => {
    // The combined filter and the scan fail; `to` alone answers, unsorted.
    const { text, result } = await run(
      { to: 'me@live.com', subject: 'zzqq', count: 10 },
      {
        ...M365,
        fail: (n, p) =>
          n === 0 || isScan(p) ? graphError(400, 'InefficientFilter') : null,
      }
    );

    expect(result._meta.returned).toBe(0);
    expect(text).not.toContain('newest first');
    expect(text).not.toContain('refused to sort');
    expect(text).toContain(
      'in no set order (Graph does not sort a search by recipient), so a match beyond that page, newer or older, would not have been seen — raise `count`, or set `receivedAfter` and `receivedBefore` around the dates you expect'
    );
    expect(text).not.toContain(DEFINITIVE);
  });

  test('to + query after a complete scan: nothing left to warn about', async () => {
    // 60 messages, all to the recipient: the scan reads every one.
    const all = Array.from({ length: 60 }, (_, i) =>
      msg({ id: `d${i}`, date: day(i), to: 'x@empresio.com' })
    );
    const { text } = await run(
      { to: 'empresio', query: 'zebra', count: 10 },
      M365,
      all
    );

    expect(text).toContain('all 60 messages were checked');
    expect(text).not.toContain('would not have been seen');
    expect(text).not.toContain('part of the mailbox (see below)');
    // `query` was not checked against the bodies: that is still said.
    expect(text).toContain('a match only in a message body may still exist');
  });

  test('to + query after a scan that stopped at its limit: newer mail was read, so not "newer or older"', async () => {
    const { text } = await run(
      { to: 'me@live.com', query: 'zzqq', count: 10 },
      M365
    );

    expect(text).toContain('the scan stopped at its limit of 500');
    expect(text).not.toContain('newer or older');
    expect(text).toContain(
      'in no set order (Graph does not sort a search by recipient), so a match beyond both that page and the local scan would not have been seen'
    );
  });

  test('rows held back twice, the first of them unsorted: still marked', async () => {
    // Bob wrote to the recipient on these days; 130 and 135 are never read.
    const hits = [100, 105, 110, 130, 135, 600, 650, 690];
    const box = Array.from({ length: 700 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        from: hits.includes(i) || i >= 695 ? 'bob@corp.com' : 'a@example.com',
        to: hits.includes(i) ? 'x@empresio.com' : 'me@live.com',
      })
    );
    const cut = (size) => ({ page: 1, size, error: graphError(500, 'X') });
    const out = await run(
      { from: 'bob@corp.com', to: 'empresio', count: 8 },
      {
        ...M365,
        // `to` alone is refused; both reads before it stop part-way.
        fail: (_n, p) =>
          isLambda(p) && !/from\//.test(p.$filter)
            ? graphError(400, 'InefficientFilter')
            : null,
        failPage: (_n, p) => {
          if (isLambda(p)) return cut(3);
          return /from\//.test(p.$filter || '') ? cut(6) : null;
        },
      },
      box
    );

    expect(out.ids).toEqual(['d690', 'd650', 'd600', 'd110', 'd105', 'd100']);
    expect(out.meta.unsorted).toBe(true);
  });

  test('the single-term `to` step: the same order, marker and footer', async () => {
    // The combined filter is refused, so `to` alone is sent.
    const out = await run(
      { to: 'empresio', subject: 'invoice', count: 3 },
      {
        ...M365,
        fail: (n) => (n === 0 ? graphError(400, 'InefficientFilter') : null),
      }
    );

    expectUnsorted({ ...out, meta: { ...out.meta } });
    expect(out.meta.finalStrategy).toBe('single-term-to');
    expect(out.calls.filter(isLambda)).toHaveLength(2);
  });

  test('a translated searchExpression: the same', async () => {
    const out = await run({ searchExpression: 'to:empresio', count: 10 }, M365);

    expectUnsorted(out);
    expect(out.meta.finalStrategy).toBe('raw-kql-translated');
    expect(out.ids).toEqual(down(109, 100));
  });

  test('unsorted rows merged with a sorted scan: the gap between them is not skipped', async () => {
    // Both `to` requests stop after their first 20 rows (days 100–119); the
    // scan of the window's newest 500 then finds days 141–160.
    const out = await run(
      { to: 'empresio', receivedBefore: day(640), count: 30 },
      {
        ...M365,
        failPage: (_n, p) =>
          isLambda(p)
            ? { page: 1, size: 20, error: graphError(500, 'X') }
            : null,
      }
    );

    expect(out.meta.finalStrategy).toBe('client-side-to');
    expect(out.ids).toEqual([...down(160, 141), ...down(119, 110)]);
    // Forty matches were read, so there really are more than 30 (#486).
    expectUnsorted(out, RAISE, 'the rest');
  });

  test('control: unsorted rows that the merge drops leave the sorted result unmarked', async () => {
    // The scan alone fills `count` with newer matches.
    const { ids, meta, text } = await run(
      { to: 'me@live.com', count: 30 },
      {
        ...M365,
        failPage: (_n, p) =>
          isLambda(p)
            ? { page: 1, size: 20, error: graphError(500, 'X') }
            : null,
      }
    );

    expect(ids).toEqual(down(2999, 2970));
    expect(meta.unsorted).toBeUndefined();
    expect(text).toContain(PAGE_BACK);
  });

  test('control: a refused sort is still reported as one', async () => {
    const { meta, text } = await run(
      { subject: 'invoice', count: 10 },
      { noSort: true }
    );

    expect(meta.sortRefused).toBe(true);
    expect(meta.unsorted).toBe(true);
    expect(text).toContain('Graph refused to sort this search');
  });

  test('control: a personal account’s local scan is sorted, so it is not marked', async () => {
    const { meta, text } = await run({ to: 'me@live.com', count: 10 });

    expect(meta.finalStrategy).toBe('client-side-to');
    expect(meta.unsorted).toBeUndefined();
    expect(text).toContain(PAGE_BACK);
  });
});

describe('the oldest page is read only when it can add something', () => {
  test('not when the newest page already fills count', async () => {
    // `from` answers before the recipient scan; Bob's newest ten all pass.
    const { calls, result, meta } = await run({
      from: 'bob@corp.com',
      to: 'me@live.com',
      count: 10,
    });

    expect(result._meta.returned).toBe(10);
    expect(meta.finalStrategy).toBe('single-term-from');
    const fromOnly = calls.filter(
      (c) => /from\//.test(c.$filter || '') && !/toRecipients/.test(c.$filter)
    );
    expect(fromOnly).toHaveLength(1);
    expect(fromOnly[0].$orderby).toBe('receivedDateTime desc');
  });

  test('read when the newest page leaves room', async () => {
    // Bob's newest ten are all to me; the search wants a recipient who only
    // appears in old mail, so the oldest page is what finds it.
    const { calls, ids } = await run({
      from: 'bob@corp.com',
      to: 'empresio',
      count: 50,
    });

    const fromOnly = calls.filter(
      (c) => /from\//.test(c.$filter || '') && !/toRecipients/.test(c.$filter)
    );
    expect(fromOnly).toHaveLength(2);
    // The other end is asked for oldest first, not left to Graph (#377).
    expect(fromOnly[1].$orderby).toBe('receivedDateTime asc');
    expect(ids.length).toBeGreaterThan(0);
  });
});

describe('a window that $search crossed is fully read', () => {
  test('crossed exactly at the cap: still not "unreached"', async () => {
    // Every message matches "body", so $search returns the newest 275. A
    // window that starts at row 240 is crossed on the fifth page (rows
    // 201–250), where the scan also reaches its 250 limit.
    const box = BOX.map((m) => ({
      ...m,
      body: 'body text',
      bodyPreview: 'body text',
    }));
    const { meta, text } = await run(
      {
        query: 'body',
        receivedAfter: day(2999 - 240),
        unreadOnly: true,
        hasAttachments: true,
        from: undefined,
        count: 50,
      },
      {},
      box
    );

    expect(meta.searchWindowUnreached).toBeUndefined();
    expect(text).not.toContain('beyond what `$search` paging can reach');
  });
});

describe('an empty combined step is not sent again by the single-term step (#364)', () => {
  const key = (p) =>
    JSON.stringify(
      Object.keys(p)
        .sort()
        .map((k) => [k, p[k]])
    );
  const duplicates = (calls) => {
    const seen = new Set();
    let dupes = 0;
    for (const c of calls) {
      const k = key(c);
      if (seen.has(k)) dupes++;
      seen.add(k);
    }
    return dupes;
  };

  test.each([
    [{ from: 'nobody-here' }],
    [{ subject: 'zzqqnomatch', count: 5 }],
    [{ from: 'nobody-here', receivedAfter: day(2000) }],
    [{ subject: 'zzqqnomatch', unreadOnly: true }],
  ])('%j sends each request once and still reports no match', async (args) => {
    const { calls, text, ids } = await run(args);
    expect(ids).toEqual([]);
    expect(duplicates(calls)).toBe(0);
    expect(text).toMatch(
      new RegExp(`${DEFINITIVE}|No emails found matching your filters`)
    );
  });

  test('the step that was skipped is not listed as attempted (#458)', async () => {
    const { meta } = await run({ from: 'nobody-here' });
    expect(meta.strategiesAttempted).toContain('combined-search');
    expect(meta.strategiesAttempted).not.toContain('single-term-from');
  });

  test('a match is still found', async () => {
    const { ids } = await run({ from: 'bob', count: 5 });
    expect(ids).toHaveLength(5);
  });
});

describe('the other end of a narrowed single-term search is the oldest (#377)', () => {
  // Bob every fifth message; the recipient matches only on days 0–60, so the
  // newest Bob page has none and the oldest has ten.
  const box = BOX.map((m, i) => ({
    ...m,
    toRecipients: [
      {
        emailAddress: {
          name: 'X',
          address: i <= 60 ? 'x@empresio.com' : 'me@live.com',
        },
      },
    ],
  }));
  const isOld = (ids) => ids.every((id) => Number(id.slice(1)) <= 60);

  test('asks Graph for the oldest page, so old matches are found even when the unsorted page is recent', async () => {
    const { ids, calls } = await run(
      { from: 'bob@corp.com', to: 'empresio', count: 10 },
      { unsortedNewest: true },
      box
    );
    expect(ids).toHaveLength(10);
    expect(isOld(ids)).toBe(true);
    expect(calls.some((c) => c.$orderby === 'receivedDateTime asc')).toBe(true);
  });

  test('when Graph refuses the ascending sort, the unsorted page is not called the oldest', async () => {
    const { text } = await run(
      { from: 'bob@corp.com', to: 'empresio', count: 10 },
      { unsortedNewest: true, noAsc: true },
      box
    );
    expect(text).not.toContain('the newest and the oldest');
  });

  test('when Graph refuses it but the unsorted page is the oldest, both ends still count', async () => {
    const { ids } = await run(
      { from: 'bob@corp.com', to: 'empresio', count: 10 },
      { noAsc: true },
      box
    );
    expect(ids).toHaveLength(10);
    expect(isOld(ids)).toBe(true);
  });
});

describe('a refused recipient filter is sent once (#376)', () => {
  const lambdaRequests = (calls) =>
    calls.filter((c) => /toRecipients\/any/.test(c.$filter || ''));

  test.each([
    [{ to: 'me@live.com' }],
    [{ to: 'me@live.com', unreadOnly: true }],
    [{ to: 'me@live.com', receivedAfter: day(2900) }],
  ])('%j: one 400, then the local scan', async (args) => {
    const { text, meta, calls } = await run(args);

    expect(lambdaRequests(calls)).toHaveLength(1);
    expect(meta.strategiesAttempted).toContain('client-side-to');
    expect(text).not.toContain('No emails found');
  });

  test('still sent twice when the requests differ (to + subject)', async () => {
    const { calls } = await run({ subject: 'invoice', to: 'empresio' });
    // Combined (subject and to) and single-term-to are different requests.
    expect(lambdaRequests(calls)).toHaveLength(2);
  });

  test('where Graph accepts the lambda, one request answers', async () => {
    const { meta, calls } = await run({ to: 'empresio' }, { lambdaOk: true });
    expect(lambdaRequests(calls)).toHaveLength(1);
    expect(meta.strategiesAttempted).toEqual(['combined-search']);
  });
});

// #413 (v3.14.3 live test, F6): with every request failing, the search said
// "No emails found" (isError false) beside a note that a request failed, and
// claimed a local `query` match that never ran.
describe('a search where no Graph request succeeded is an error (#413)', () => {
  const NONE_SUCCEEDED = "Couldn't search the mailbox";

  test('the live-test repro: every request a 400 with an unknown code', async () => {
    const { result, text } = await run(
      { query: 'invoice', count: 5 },
      { fail: () => graphError(400, 'ErrorSomethingNew', 'secret detail') }
    );

    expect(result.isError).toBe(true);
    expect(text).toContain(NONE_SUCCEEDED);
    expect(text).toContain('400 ErrorSomethingNew');
    // A 400 is not temporary: check what was sent (#413 follow-up).
    expect(text).toMatch(/Next step: .*check the search parameters/);
    expect(text).not.toContain('often temporary');
    expect(text).toContain('`auth` with action=about');
    expect(text).not.toContain('No emails found');
    expect(text).not.toContain('matched locally');
    expect(text).not.toContain('secret detail');
  });

  test.each([
    [{ subject: 'zzzqqq' }],
    [{ query: 'invoice' }],
    [{ to: 'empresio' }],
    [{ from: 'bob', to: 'empresio', subject: 'invoice' }],
    [{ query: 'invoice', receivedBefore: day(100) }],
    [{ searchExpression: 'invoice OR note' }],
    [{ searchExpression: 'from:bob@corp.com' }],
  ])('%j with every request failing', async (args) => {
    for (const [name, error] of FAILURES) {
      const { result, text } = await run(args, { fail: () => error });

      expect([name, result.isError]).toEqual([name, true]);
      expect(text).toContain(NONE_SUCCEEDED);
      expect([name, text]).toEqual([
        name,
        expect.stringMatching(expectedNextStep(error)),
      ]);
      expect(text).not.toContain('No emails found');
    }
  });

  test('a stale folder ID (every request 404) says to look the folder up, not to wait', async () => {
    const { result, text } = await run(
      { subject: 'invoice', searchAllFolders: false, folder: 'AAMkStale=' },
      { fail: () => graphError(404, 'ErrorItemNotFound') }
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('404 ErrorItemNotFound');
    expect(text).toMatch(/Next step: .*`folders` action=list/);
    expect(text).not.toContain('often temporary');
  });

  test("the client's own pre-request refusal shows its own text, not retry advice", async () => {
    const refusal =
      'Invalid resource path: IDs must not contain "." or ".." path segments';
    const { result, text } = await run(
      { subject: 'invoice' },
      { fail: () => new Error(refusal) }
    );

    expect(result.isError).toBe(true);
    expect(text).toContain(refusal);
    expect(text).not.toContain('no request to Microsoft Graph succeeded');
    expect(text).toMatch(/Next step: .*`folders` action=list/);
    expect(text).not.toContain('often temporary');
  });

  test('refusals, then failures of everything else: still an error', async () => {
    // The recipient filter is refused (an answer, but no mail), then the
    // local scan fails: nothing was searched.
    const { result, text } = await run(
      { to: 'nobody-at-all' },
      failWhen(isScan, graphError(502, 'UnknownError'))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain(`${NONE_SUCCEEDED}`);
    expect(text).toContain('502 UnknownError');
    expect(text).not.toContain('matched locally');
  });

  // Live F1: every `$filter`/`$search` shape refused (InefficientFilter on a
  // large mailbox), no local scan. It said "no message in this mailbox
  // matches" with no incomplete flag, though nothing was searched.
  test.each([
    [{ from: 'substack.com', searchAllFolders: true, count: 5 }],
    [{ subject: 'invoice', searchAllFolders: false }],
    [{ from: 'bob', subject: 'invoice', searchAllFolders: false }],
    [{ from: 'bob', searchAllFolders: false }],
  ])(
    '%j with every request refused (400 InefficientFilter) is an error (F1)',
    async (args) => {
      const { result, text, calls } = await run(args, {
        fail: () => graphError(400, 'InefficientFilter', 'secret detail'),
      });

      expect(calls.length).toBeGreaterThan(0);
      expect(result.isError).toBe(true);
      expect(text).toContain(
        "Couldn't search the mailbox: Microsoft Graph refused every form of this search (400 InefficientFilter), so nothing was searched."
      );
      expect(text).toMatch(/Next step: Don't report that no message matches/);
      expect(text).toContain('`query`');
      expect(text).not.toContain('No emails found');
      expect(text).not.toContain(DEFINITIVE);
      expect(text).not.toContain('secret detail');
    }
  );

  // Review: the next step offers only what the search didn't already do.
  const stepOf = (text) => text.slice(text.indexOf('Next step:'));
  const refuseAll = { fail: () => graphError(400, 'InefficientFilter') };

  test('one folder with a date window already: suggests the full-text forms only', async () => {
    const { result, text } = await run(
      { subject: 'invoice', searchAllFolders: false, receivedAfter: day(2000) },
      refuseAll
    );

    expect(result.isError).toBe(true);
    const step = stepOf(text);
    expect(step).toContain('`query`');
    expect(step).toContain('plain `searchExpression`');
    expect(step).not.toContain('one `folder`');
    expect(step).not.toContain('`receivedAfter`');
  });

  test('all folders and no window: suggests one folder and a window too', async () => {
    const { text } = await run({ from: 'substack.com' }, refuseAll);

    const step = stepOf(text);
    expect(step).toContain('`query`');
    expect(step).toContain('one `folder`');
    expect(step).toContain('`receivedAfter`/`receivedBefore`');
  });

  test('a `query` search already: does not suggest `query` again', async () => {
    const { result, text } = await run(
      { query: 'invoice', searchAllFolders: false, receivedBefore: day(2000) },
      refuseAll
    );

    expect(result.isError).toBe(true);
    const step = stepOf(text);
    expect(step).not.toContain('in `query`');
    expect(step).toContain('plain `searchExpression`');
  });

  test('every request refused with ErrorInvalidUrlQueryFilter names that code', async () => {
    const { result, text } = await run(
      { subject: 'invoice' },
      { fail: () => graphError(400, 'ErrorInvalidUrlQueryFilter') }
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('(400 ErrorInvalidUrlQueryFilter)');
  });

  test('a searchExpression Graph rejects as bad KQL keeps the #340 message', async () => {
    const { result, text } = await run(
      { searchExpression: 'invoice AND (receipt' },
      {
        fail: () =>
          graphError(
            400,
            'BadRequest',
            "Syntax error: character '(' is not valid at position 12"
          ),
      }
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain('rejected the `searchExpression`');
    expect(text).not.toContain('refused every form');
  });

  test('refusals, then a scan that succeeds with nothing: an answer, not an error', async () => {
    const { result, text, meta } = await run({ to: 'nobody-at-all' });

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBeUndefined();
    expect(text).toContain('No emails found');
    expect(text).toContain('`to` was matched locally');
  });

  test('a refused step followed by a successful one returns its results', async () => {
    const { result, meta } = await run(
      { subject: 'invoice', count: 5 },
      failAt(0, graphError(400, 'InefficientFilter'))
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(5);
    expect(meta.incomplete).toBeUndefined();
  });

  test('a step that answered, then a failed one: the partial note', async () => {
    const { result, text, meta } = await run(
      { from: 'bob', subject: 'zzzqqq' },
      failAt(1, graphError(503, 'ServiceUnavailable'))
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    expect(text).toContain('No emails found');
    expect(text).toContain(
      'a request to Microsoft Graph failed (503 ServiceUnavailable)'
    );
    // The failure is the only gap: the lead says so, and no scope line
    // calls it a filter limit (or says nothing matches).
    expect(text.split('**Suggestions:**\n')[1].split('\n')).toEqual([
      '- Run the search again',
      '- `subject` is a substring match — try a shorter, more distinctive fragment',
      '- All 2 filters must match the same message — try removing one',
    ]);
  });

  test('a local scan that failed is not reported as a local match', async () => {
    // `from` answers (no message also goes to the recipient); the scan fails.
    const { result, text, meta } = await run(
      { from: 'bob', to: 'nobody-at-all', count: 25 },
      failWhen(isScan, graphError(502, 'UnknownError'))
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    expect(meta.strategiesAttempted).toContain('client-side-to');
    expect(text).not.toContain('matched locally after');
    expect(text).toContain('a request to Microsoft Graph failed');
  });
});

// #419 (v3.14.3 third live pass, F7): during an outage every ladder step was
// tried, each after the client's own retries (12-16 requests, 7-12 s), before
// the same error. Review: a single 5xx can be about one request shape (a
// degraded `$search`, an expensive combined filter), so the ladder stops only
// after outright failures on two different shapes, or two failures the client
// already retried (503/504/429/timeout), or a 429 asking for more than 60 s.
describe('the ladder stops on an outage, not on one failed shape (#419)', () => {
  const OUTAGE = [
    ['503', graphError(503, 'ServiceUnavailable')],
    ['504', graphError(504, 'GatewayTimeout')],
    ['500', graphError(500, 'InternalServerError')],
    ['502', graphError(502, 'UnknownError')],
    ['429 (after the client retries)', graphError(429, 'TooManyRequests')],
    [
      'a network error',
      Object.assign(new Error('Network error during API call: timed out'), {
        code: 'ETIMEDOUT',
      }),
    ],
  ];

  test.each(OUTAGE)(
    '%s on every request: the #413 error after at most 3 requests',
    async (_n, error) => {
      for (const args of [
        { query: 'invoice' },
        { query: 'invoice', receivedAfter: day(2000) },
        { subject: 'invoice' },
        { from: 'bob', to: 'empresio', subject: 'invoice' },
        { searchExpression: 'from:bob@corp.com' },
      ]) {
        const { result, text, calls } = await run(args, { fail: () => error });

        expect([args, calls.length <= 3]).toEqual([args, true]);
        expect(result.isError).toBe(true);
        expect(text).toContain(
          "Couldn't search the mailbox: no request to Microsoft Graph succeeded"
        );
        expect(text).toMatch(/Next step: This is often temporary/);
      }
    }
  );

  // N6 (fourth live pass): a single-term step resent the combined request
  // after it failed outright, the identical URL, which the client had
  // already retried. For `to`, whose step has a local scan after it, it is
  // no longer resent. For `from`/`subject` that request is the only one that
  // returns the newest matches, so it is resent once and the outage rule
  // ends the search there, after two requests (review).
  const requestKeyOf = (c) =>
    JSON.stringify(
      Object.keys(c)
        .sort()
        .map((k) => [k, c[k]])
    );
  const RETRIED = OUTAGE.filter(([n]) => !/^50[02]$/.test(n));

  test.each(RETRIED)(
    '%s on every request: a to search sends no request twice (N6)',
    async (_n, error) => {
      for (const args of [
        { to: 'empresio' },
        { to: 'x@empresio.com' },
        { to: 'empresio', searchAllFolders: false },
      ]) {
        const { result, calls } = await run(args, { fail: () => error });
        const keys = calls.map(requestKeyOf);

        expect([args, keys.length]).toEqual([args, new Set(keys).size]);
        expect([args, calls.length <= 3]).toEqual([args, true]);
        expect(result.isError).toBe(true);
      }
    }
  );

  test.each(RETRIED)(
    '%s on every request: a from/subject search ends after two requests (N6)',
    async (_n, error) => {
      for (const args of [
        { from: 'bob' },
        { subject: 'invoice' },
        { from: 'bob@corp.com' },
        { subject: 'invoice', unreadOnly: true },
        { from: 'bob', searchAllFolders: false },
      ]) {
        const { result, calls } = await run(args, { fail: () => error });

        expect([args, calls.length <= 2]).toEqual([args, true]);
        expect(result.isError).toBe(true);
      }
    }
  );

  // Review: after one 503 burst the step must still return the NEWEST
  // matches, never Graph's unsorted (oldest) page or a "refused to sort"
  // footer: Graph didn't refuse anything.
  test.each([
    [
      { from: 'bob', count: 10 },
      Array.from({ length: 10 }, (_, k) => `d${2995 - 5 * k}`),
    ],
    [
      { subject: 'invoice', count: 5 },
      Array.from({ length: 5 }, (_, k) => `d${2997 - 3 * k}`),
    ],
  ])(
    'one 503 on the first request of %j: the newest matches, newest first (N6 review)',
    async (args, newest) => {
      const { result, text, ids } = await run(
        args,
        failAt(0, graphError(503, 'ServiceUnavailable'))
      );

      expect(result.isError).toBeUndefined();
      expect(ids).toEqual(newest);
      expect(text).not.toContain('refused to sort');
      expect(result._meta.searchMetadata.sortRefused).toBeUndefined();
    }
  );

  test('one 500 on the first request, then later steps answer: results', async () => {
    const { result, meta, calls } = await run(
      { subject: 'invoice', count: 5 },
      failAt(0, graphError(500, 'InternalServerError'))
    );

    expect(calls.length).toBeGreaterThan(1);
    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(5);
    expect(meta.incomplete).toBe(true);
  });

  test('a degraded $search (5xx) with working filters: results', async () => {
    const { result, ids } = await run(
      { query: 'invoice', count: 5 },
      failWhen((p) => Boolean(p.$search), graphError(502, 'UnknownError'))
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toHaveLength(5);
  });

  test('a 504 on the combined filter only: the single-term step answers', async () => {
    const { result, ids } = await run(
      { from: 'bob', subject: 'invoice', count: 5 },
      failAt(0, graphError(504, 'GatewayTimeout'))
    );

    expect(result.isError).toBeUndefined();
    expect(ids.length).toBeGreaterThan(0);
  });

  // P1 (fifth live pass): from + subject after one failure of the combined
  // request sampled single-term pages, matched none locally and answered
  // "No emails found". The combined request is resent once instead.
  const NEWEST_BOB_INVOICES = ['d2985', 'd2970', 'd2955', 'd2940', 'd2925'];
  test.each([
    ['500', graphError(500, 'InternalServerError')],
    ['503 (after the client retries)', graphError(503, 'ServiceUnavailable')],
    ['429 (after the client retries)', graphError(429, 'TooManyRequests')],
    [
      'a network error',
      Object.assign(new Error('Network error during API call: reset'), {
        code: 'ECONNRESET',
      }),
    ],
  ])(
    'one %s on a from + subject combined request: resent once, the newest matches (P1)',
    async (_n, error) => {
      const { result, ids, meta, calls, text } = await run(
        { from: 'bob', subject: 'invoice', count: 5 },
        failAt(0, error)
      );

      expect(result.isError).toBeUndefined();
      expect(ids).toEqual(NEWEST_BOB_INVOICES);
      expect(calls).toHaveLength(2);
      expect(requestKeyOf(calls[1])).toBe(requestKeyOf(calls[0]));
      expect(meta.incomplete).toBeUndefined();
      expect(text).not.toContain('Partial coverage');
    }
  );

  // Wave K review: with the resend, an outage on a two-term search still
  // ends within three logical requests, the combined one sent at most twice.
  test.each(OUTAGE)(
    '%s on every request of a two-term search: at most 3 requests (P1)',
    async (_n, error) => {
      for (const args of [
        { from: 'bob', subject: 'invoice' },
        { subject: 'invoice', to: 'empresio' },
        { from: 'bob', to: 'empresio', searchAllFolders: false },
      ]) {
        const { result, text, calls } = await run(args, { fail: () => error });
        const combined = calls.filter(
          (c) => requestKeyOf(c) === requestKeyOf(calls[0])
        );

        expect([args, calls.length <= 3]).toEqual([args, true]);
        expect([args, combined.length <= 2]).toEqual([args, true]);
        expect(result.isError).toBe(true);
        expect(text).toContain(
          "Couldn't search the mailbox: no request to Microsoft Graph succeeded"
        );
      }
    }
  );

  test('the combined request failing twice: the ladder goes on, and a miss says it is incomplete (P1)', async () => {
    const error = graphError(500, 'InternalServerError');
    const { result, text, meta } = await run(
      { from: 'bob', subject: 'zzzqqq', count: 5 },
      { fail: (i) => (i < 2 ? error : null) }
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    // The first words say the search is incomplete and why, never a bare
    // "No emails found".
    expect(text).toMatch(
      /^Search incomplete: a request to Microsoft Graph failed \(500 InternalServerError\), so an email matching your filters may exist that was not checked\./
    );
    expect(text).not.toMatch(/^No emails found/);
    // Said once: the suggestions keep only what to do about it (I6). The
    // scope line is for the local narrowing, which the next line explains.
    expect(text.match(/Microsoft Graph failed/g)).toHaveLength(1);
    expect(text.split('**Suggestions:**\n')[1].split('\n')).toEqual([
      '- All folders were searched, but some filters could only be checked against part of the mailbox (see below), so a match may still exist',
      '- The other filters were applied locally to 10 messages the server-side filter returned, the newest and the oldest, so a match between them would not have been seen — set `receivedAfter` and `receivedBefore` around the dates you expect',
      '- Run the search again',
      '- `subject` is a substring match — try a shorter, more distinctive fragment',
      '- All 2 filters must match the same message — try removing one',
    ]);
  });

  test('a field-scoped searchExpression whose $search fails (5xx) is still translated', async () => {
    const { result, ids } = await run(
      { searchExpression: 'from:bob@corp.com', count: 5 },
      failWhen(
        (p) => Boolean(p.$search),
        graphError(500, 'InternalServerError')
      )
    );

    expect(result.isError).toBeUndefined();
    expect(ids.length).toBeGreaterThan(0);
  });

  test('a 429 asking for more than 60 s stops at once, and says how long to wait', async () => {
    const throttled = Object.assign(graphError(429, 'TooManyRequests'), {
      retryAfter: 120,
    });
    const { result, text, calls } = await run(
      { query: 'invoice' },
      { fail: () => throttled }
    );

    expect(calls).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(text).toContain('429 TooManyRequests');
    expect(text).toMatch(/Next step: .*120 seconds/);
    expect(text).not.toContain('wait a minute');
  });

  test('a long 429 after a request answered: the partial note says how long to wait (N3)', async () => {
    const throttled = Object.assign(graphError(429, 'TooManyRequests'), {
      retryAfter: 120,
    });
    const { result, text, meta } = await run(
      { subject: 'invoice', to: 'nobody-at-all', count: 25 },
      failWhen(
        (p) => /contains\(subject/.test(p.$filter || '') && p.$orderby,
        throttled
      )
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    expect(text).toMatch(
      /^Search incomplete: a request to Microsoft Graph failed \(429 TooManyRequests\)/
    );
    expect(text).toContain(
      '- Microsoft Graph asked to wait 120 seconds (about 2 minutes), so wait at least that long, then run the search again'
    );
    expect(text.match(/Microsoft Graph failed/g)).toHaveLength(1);
  });

  test('a refusal does not count: the next step answers', async () => {
    const { result, calls } = await run(
      { subject: 'invoice', count: 5 },
      failAt(0, graphError(400, 'InefficientFilter'))
    );

    expect(calls.length).toBeGreaterThan(1);
    expect(result._meta.returned).toBe(5);
  });

  test('a failure after a request answered keeps going, and is marked partial', async () => {
    const { result, meta } = await run(
      { subject: 'invoice', to: 'nobody-at-all', count: 25 },
      failWhen(
        (p) => /contains\(subject/.test(p.$filter || '') && p.$orderby,
        graphError(503, 'ServiceUnavailable')
      )
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
  });

  test('a date or boolean filter alone keeps its own error on an outage', async () => {
    const { result, text } = await run(
      { unreadOnly: true },
      { fail: () => graphError(503, 'ServiceUnavailable') }
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('`unreadOnly` could not be applied');
  });
});

// #413 R1 (seventh live pass): on a personal account a `to` search scans mail
// in 50-message pages. When a later page failed (400, 200, 500), the pages
// already read were thrown away and the search said "no request to Microsoft
// Graph succeeded". Every page that answered counts, and its matches are kept
// under the partial-coverage wording.
describe('a later page that fails keeps the pages already read (#413 R1)', () => {
  /** Fail page `k` of every multi-page read matching `test`. */
  const failPageWhen = (test, k, error, size) => ({
    failPage: (_i, params, endpoint) =>
      test(params, endpoint) ? { page: k, error, size } : null,
  });
  const isSubject = (p) => /contains\(subject/.test(p.$filter || '');
  const throttled = () =>
    Object.assign(graphError(429, 'TooManyRequests'), { retryAfter: 120 });
  const LEAD_500 =
    'Search incomplete: a request to Microsoft Graph failed (500 InternalServerError), so an email matching your filters may exist that was not checked.';

  test.each([
    ['500', graphError(500, 'InternalServerError'), '500 InternalServerError'],
    [
      '503 (after the client retries)',
      graphError(503, 'ServiceUnavailable'),
      '503 ServiceUnavailable',
    ],
  ])(
    'the live repro (%s on the scan’s second page): the first page’s matches, marked partial',
    async (_n, error, label) => {
      const { result, text, meta, ids, calls } = await run(
        { to: 'me@live.com', count: 5 },
        failPageWhen(isScan, 1, error)
      );

      expect(result.isError).toBeUndefined();
      expect(ids).toEqual(['d2999', 'd2998', 'd2997', 'd2996', 'd2995']);
      expect(meta.incomplete).toBe(true);
      expect(meta.candidatesScanned).toBe(51);
      expect(text).toContain(
        `> **Partial coverage**: A request to Microsoft Graph failed (${label}) after 51 messages had been scanned locally, so these results may be incomplete. Run the search again.`
      );
      expect(text).not.toContain('no request to Microsoft Graph succeeded');
      expect(text).not.toContain('All folders were');
      // The refused lambda, then the scan: nothing sent again.
      expect(calls).toHaveLength(2);
    }
  );

  test('a page failure before any match: no match in the part that was checked', async () => {
    const { result, text, meta } = await run(
      { to: 'nobody-at-all', count: 5 },
      failPageWhen(isScan, 2, graphError(500, 'InternalServerError'))
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    expect(text).toBe(
      `${LEAD_500} No emails found in the part of "all folders" that was checked (filters: to).\n\n**Suggestions:**\n- \`to\` was matched locally after the server-side filter came back empty — 102 recent messages examined before a failed request stopped the scan\n- Run the search again`
    );
  });

  test('a windowed scan: the matches from the pages read, newest first', async () => {
    const { result, text, meta, ids } = await run(
      { to: 'empresio', receivedBefore: day(170), count: 5 },
      failPageWhen(isScan, 1, graphError(500, 'InternalServerError'))
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d160', 'd159', 'd158', 'd157', 'd156']);
    expect(meta.incomplete).toBe(true);
    expect(text).toContain('after 51 messages had been scanned locally');
  });

  test('a long 429 on a later page: the results say how long to wait', async () => {
    const { result, text } = await run(
      { to: 'me@live.com', count: 5 },
      failPageWhen(isScan, 1, throttled())
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      '> **Partial coverage**: A request to Microsoft Graph failed (429 TooManyRequests) after 51 messages had been scanned locally, so these results may be incomplete. Microsoft Graph asked to wait 120 seconds (about 2 minutes), so wait at least that long, then run the search again.'
    );
    expect(text).not.toContain('Run the search again.');
  });

  test('a long 429 on a later page with no match: the suggestion says how long to wait', async () => {
    const { result, text } = await run(
      { to: 'nobody-at-all', count: 5 },
      failPageWhen(isScan, 1, throttled())
    );

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(
      /^Search incomplete: a request to Microsoft Graph failed \(429 TooManyRequests\)/
    );
    expect(text.split('**Suggestions:**\n')[1].split('\n')).toEqual([
      '- `to` was matched locally after the server-side filter came back empty — 51 recent messages examined before a failed request stopped the scan',
      '- Microsoft Graph asked to wait 120 seconds (about 2 minutes), so wait at least that long, then run the search again',
    ]);
  });

  test('a stopped scan is not an outage start: the subject step still runs, and both are merged', async () => {
    const { result, meta, ids, calls } = await run(
      { to: 'me@live.com', subject: 'invoice', count: 5 },
      failPageWhen(isScan, 1, graphError(503, 'ServiceUnavailable'))
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d2997', 'd2994', 'd2991', 'd2988', 'd2985']);
    expect(meta.incomplete).toBe(true);
    expect(calls.some((c) => isSubject(c) && c.$orderby)).toBe(true);
  });

  test('a server-side step reading two pages (count over 50): the first page is kept', async () => {
    const { result, text, meta } = await run(
      { subject: 'invoice', count: 100 },
      failPageWhen(isSubject, 1, graphError(503, 'ServiceUnavailable'))
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(50);
    expect(meta.incomplete).toBe(true);
    expect(text).toContain(
      '> **Partial coverage**: A request to Microsoft Graph failed (503 ServiceUnavailable), so these results may be incomplete. Run the search again.'
    );
  });

  test.each([
    [
      '401',
      graphError(401, 'InvalidAuthenticationToken'),
      'Authentication required.',
    ],
    [
      '403',
      graphError(403, 'ErrorAccessDenied'),
      'Microsoft Graph refused this search (403 ErrorAccessDenied)',
    ],
  ])(
    'a %s on a later page is an access error, not a partial result',
    async (_n, error, wording) => {
      const { result, text } = await run(
        { to: 'me@live.com', count: 5 },
        failPageWhen(isScan, 1, error)
      );

      expect(result.isError).toBe(true);
      expect(text).toContain(wording);
      expect(text).not.toContain('Partial coverage');
    }
  );

  const REFUSED_PAGE =
    "Microsoft Graph refused a later page, so running the same search again won't help: narrow it (a `receivedAfter`/`receivedBefore` window or more specific terms) so fewer pages are read";

  test('a 400 on a later page: narrowing advice, not "run it again" (with matches)', async () => {
    const { result, text, meta } = await run(
      { to: 'me@live.com', count: 5 },
      failPageWhen(isScan, 1, graphError(400, 'BadRequest'))
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(5);
    expect(meta.incomplete).toBe(true);
    expect(text).toContain(
      `> **Partial coverage**: A request to Microsoft Graph failed (400 BadRequest) after 51 messages had been scanned locally, so these results may be incomplete. ${REFUSED_PAGE}.`
    );
    expect(text).not.toContain('Run the search again');
  });

  test('a 400 on a later page: narrowing advice, not "run it again" (no match)', async () => {
    const { result, text } = await run(
      { to: 'nobody-at-all', count: 5 },
      failPageWhen(isScan, 1, graphError(400, 'BadRequest'))
    );

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/^Search incomplete: .*\(400 BadRequest\)/);
    expect(text.split('**Suggestions:**\n')[1].split('\n')).toEqual([
      '- `to` was matched locally after the server-side filter came back empty — 51 recent messages examined before a failed request stopped the scan',
      `- ${REFUSED_PAGE}`,
    ]);
  });

  const onePartialNote = (text) => {
    expect(text.match(/Partial coverage/g)).toHaveLength(1);
    expect(text).toContain('A request to Microsoft Graph failed');
    expect(text).not.toContain('Raise `count`');
    expect(text).not.toContain('there may be more beyond them');
    expect(text).not.toContain('between the two');
  };

  test('a $search read whose first call stops part-way (count over 50): the subject step fills `count` (#413)', async () => {
    const { result, text, meta } = await run(
      { query: 'invoice', count: 100 },
      failPageWhen((p) => Boolean(p.$search), 1, graphError(500, 'X'))
    );

    expect(result.isError).toBeUndefined();
    // The `$search` read's 50, then the single-term subject read, merged:
    // v3.14.2 dropped the failed read and that step found 100.
    expect(result._meta.returned).toBe(100);
    expect(meta.incomplete).toBe(true);
    onePartialNote(text);
  });

  test('a $search follow-up page cut short with no match in the window: not "beyond paging"', async () => {
    const { result, text, meta } = await run(
      { query: 'invoice', receivedBefore: day(100), count: 50 },
      { ...PAGED, ...failPageWhen(isNextPage, 1, graphError(500, 'X'), 20) }
    );

    expect(result.isError).toBeUndefined();
    expect(meta.incomplete).toBe(true);
    expect(meta.searchWindowUnreached).toBeUndefined();
    expect(text).not.toContain('beyond what `$search` paging can reach');
    expect(text).toContain('A request to Microsoft Graph failed (500 X)');
  });

  test('a $search follow-up page cut short with matches in the window: only the failure note', async () => {
    const { result, text, meta } = await run(
      { query: 'invoice', receivedBefore: day(2900), count: 50 },
      { ...PAGED, ...failPageWhen(isNextPage, 1, graphError(500, 'X'), 20) }
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBeGreaterThan(0);
    expect(meta.incomplete).toBe(true);
    expect(meta.searchWindowUnreached).toBeUndefined();
    onePartialNote(text);
  });

  test('a single-term from + to page cut short: no "other end" read; the `to` scan fills `count` (P1)', async () => {
    const isFrom = (p) => /from\/emailAddress/.test(p.$filter || '');
    const { result, text, meta, calls } = await run(
      { from: 'bob', to: 'me@live.com', count: 100 },
      failPageWhen(
        (p) => isFrom(p) && Boolean(p.$orderby),
        1,
        graphError(500, 'X')
      )
    );

    expect(result.isError).toBeUndefined();
    // The from read's 50, merged with the `to` scan's matches (#413 P1).
    expect(result._meta.returned).toBe(100);
    expect(meta.incomplete).toBe(true);
    expect(calls.some((c) => / asc$/.test(c.$orderby || ''))).toBe(false);
    // The failure, and the scan's own limit; nothing about the other end.
    expect(text.match(/Partial coverage/g)).toHaveLength(2);
    expect(text).toContain('A request to Microsoft Graph failed');
    expect(text).toContain('the scan stopped at its limit of 500');
    expect(text).not.toContain('between the two');
  });

  test('the scan’s first page failing after the refused lambda: still the #413 error', async () => {
    const { result, text, calls } = await run(
      { to: 'me@live.com', count: 5 },
      failWhen(isScan, graphError(500, 'InternalServerError'))
    );

    expect(calls).toHaveLength(2);
    expect(result.isError).toBe(true);
    expect(text).toContain(
      "Couldn't search the mailbox: no request to Microsoft Graph succeeded (500 InternalServerError)"
    );
  });

  test.each([
    ['503', graphError(503, 'ServiceUnavailable')],
    ['500', graphError(500, 'InternalServerError')],
  ])(
    'an outage (%s on every request and every page) still ends within 3 requests',
    async (_n, error) => {
      for (const args of [
        { to: 'me@live.com' },
        { to: 'empresio', subject: 'invoice' },
        { subject: 'invoice', count: 100 },
      ]) {
        const { result, calls } = await run(args, {
          fail: () => error,
          failPage: () => ({ page: 1, error }),
        });

        expect([args, calls.length <= 3]).toEqual([args, true]);
        expect(result.isError).toBe(true);
      }
    }
  );
});

describe('a read a failure cut short reads as the failure only (#413 eighth pass)', () => {
  const failPageWhen = (test, k, error, size) => ({
    failPage: (_i, params, endpoint) =>
      test(params, endpoint) ? { page: k, error, size } : null,
  });
  const isFrom = (p) => /from\/emailAddress/.test(p.$filter || '');
  const isSubject = (p) => /contains\(subject/.test(p.$filter || '');
  // 600 messages: Bob on even days, "Invoice" on even days, and to
  // me@live.com only every twentieth day, so a page of Bob's or of the
  // invoices has only some rows (5 of 50) that also match `to`.
  const SPARSE = Array.from({ length: 600 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: i % 2 === 0 ? `Invoice ${i}` : `Note ${i}`,
      from: i % 2 === 0 ? 'bob@corp.com' : 'alice@example.com',
      fromName: i % 2 === 0 ? 'Bob' : 'Alice',
      to: i % 20 === 0 ? 'me@live.com' : 'other@corp.com',
    })
  );
  const failureNoteOnly = (text) => {
    expect(text).toContain('A request to Microsoft Graph failed');
    expect(text).not.toContain('there may be more beyond them');
    expect(text).not.toContain('Raise `count`');
    expect(text).not.toContain('between the two');
    expect(text).not.toMatch(/more emails/i);
  };

  test.each([
    ['500', graphError(500, 'InternalServerError'), 'Run the search again.'],
    ['400', graphError(400, 'BadRequest'), 'refused a later page'],
  ])(
    'from + to, the from read cut short by a %s, some rows matching: the failure note, then the `to` scan as v3.14.2 (P1)',
    async (_n, error, advice) => {
      const { result, text, meta, ids } = await run(
        { from: 'bob', to: 'me@live.com', count: 100 },
        failPageWhen((p) => isFrom(p) && Boolean(p.$orderby), 1, error),
        SPARSE
      );

      expect(result.isError).toBeUndefined();
      // The from read's 5, then the `to` scan's matches over the newest 500
      // (#413 eleventh pass, P1): every twentieth day from 580 down to 100.
      expect(ids.slice(0, 5)).toEqual(['d580', 'd560', 'd540', 'd520', 'd500']);
      expect(ids).toEqual(
        Array.from({ length: 25 }, (_, k) => `d${580 - 20 * k}`)
      );
      expect(meta.incomplete).toBe(true);
      expect(meta.narrowedCandidates).toBeUndefined();
      // The failure, and the scan's own limit (it really stopped at 500).
      expect(text.match(/Partial coverage/g)).toHaveLength(2);
      expect(text).toContain('the scan stopped at its limit of 500');
      expect(text).toContain(advice);
      failureNoteOnly(text);
    }
  );

  test('to + subject, the subject read cut short, some rows matching: no "more were available" note', async () => {
    const { result, text, meta, ids } = await run(
      { to: 'me@live.com', subject: 'invoice', count: 100 },
      failPageWhen(
        (p) => isSubject(p) && Boolean(p.$orderby),
        1,
        graphError(500, 'InternalServerError')
      ),
      SPARSE
    );

    expect(result.isError).toBeUndefined();
    // The scan's 25 matches (the newest 500 messages) and the subject
    // page's 5, merged.
    expect(ids).toHaveLength(25);
    expect(ids[0]).toBe('d580');
    expect(result._meta.hasMore).toBe(false);
    expect(meta.incomplete).toBe(true);
    expect(meta.narrowedCandidates).toBeUndefined();
    failureNoteOnly(text);
    // The failure and the scan's own limit (it really stopped at 500).
    expect(text.match(/Partial coverage/g)).toHaveLength(2);
    expect(text).toContain('the scan stopped at its limit of 500');
  });

  test('control: a second page read without a failure still says what was not read', async () => {
    const { result, text } = await run(
      { from: 'bob', to: 'me@live.com', count: 10 },
      {},
      SPARSE
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.hasMore).toBe(true);
    expect(text).toContain('between the two');
  });
});

describe('a later $search page read one at a time: the same advice as other later pages (#413 eighth pass, R3)', () => {
  /** Fail the `k`th follow-up (nextLink) request (1-based) with `error`. */
  const failNextPage = (k, error) => {
    let seen = 0;
    return {
      fail: (_i, _p, endpoint) =>
        isNextPage(_p, endpoint) && ++seen === k ? error : null,
    };
  };
  const REFUSED_PAGE =
    "Microsoft Graph refused a later page, so running the same search again won't help: narrow it (a `receivedAfter`/`receivedBefore` window or more specific terms) so fewer pages are read";

  test.each([
    ['receivedAfter, 2nd page', { receivedAfter: day(2700) }, 1],
    ['receivedBefore, 3rd page', { receivedBefore: day(2990) }, 2],
  ])(
    'query + %s refused with a 400: narrow, not "run it again"',
    async (_n, window, k) => {
      const { result, text, meta } = await run(
        { query: 'invoice', count: 100, ...window },
        { ...PAGED, ...failNextPage(k, graphError(400, 'BadRequest')) }
      );

      expect(result.isError).toBeUndefined();
      expect(result._meta.returned).toBeGreaterThan(0);
      expect(meta.incomplete).toBe(true);
      expect(text).toContain(
        `> **Partial coverage**: A request to Microsoft Graph failed (400 BadRequest), so these results may be incomplete. ${REFUSED_PAGE}.`
      );
      expect(text).not.toContain('Run the search again');
    }
  );

  test('a 500 on that page: run it again', async () => {
    const { result, text } = await run(
      { query: 'invoice', count: 100, receivedAfter: day(2700) },
      failNextPage(1, graphError(500, 'InternalServerError'))
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      '> **Partial coverage**: A request to Microsoft Graph failed (500 InternalServerError), so these results may be incomplete. Run the search again.'
    );
    expect(text).not.toContain('refused a later page');
  });

  test('a long 429 on that page: wait, then run it again', async () => {
    const { result, text } = await run(
      { query: 'invoice', count: 100, receivedAfter: day(2700) },
      failNextPage(
        1,
        Object.assign(graphError(429, 'TooManyRequests'), { retryAfter: 120 })
      )
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      'Microsoft Graph asked to wait 120 seconds (about 2 minutes), so wait at least that long, then run the search again.'
    );
    expect(text).not.toContain('refused a later page');
  });
});

describe('a scan that read every message in scope ends the search (#413 eighth pass, S1)', () => {
  const isDateOnly = (p) =>
    p.$orderby &&
    /^receivedDateTime ge \S+$/.test(p.$filter || '') &&
    Number(p.$top) < 50;
  const strategies = (result) =>
    result._meta.searchMetadata.strategiesAttempted;

  test('to + receivedAfter, the whole window scanned, no match: no date-only re-read, a plain "none matched"', async () => {
    const { result, text, calls } = await run({
      to: 'nobody-at-all',
      receivedAfter: day(2700),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(calls.some(isDateOnly)).toBe(false);
    // The refused recipient filter, then the scan: nothing re-read.
    expect(calls).toHaveLength(2);
    expect(strategies(result)).not.toContain('boolean-filters-only');
    expect(text.split('**Suggestions:**\n')[1].split('\n').slice(0, 2)).toEqual(
      [
        '- All folders were searched and every message in the date window was checked, so no message in that window matches these filters',
        '- `to` was matched locally after the server-side filter came back empty — all 300 messages in the date window were checked, and none matched',
      ]
    );
    expect(text).not.toContain('may still exist');
    expect(text).not.toContain('raise `count`');
    expect(text).not.toContain(DEFINITIVE);
  });

  test('from + to + window: the from page narrowed to nothing is moot once the scan read the whole window', async () => {
    const { result, text } = await run({
      from: 'bob',
      to: 'nobody-at-all',
      receivedAfter: day(2700),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(strategies(result)).not.toContain('boolean-filters-only');
    expect(text).toContain(
      'every message in the date window was checked, so no message in that window matches these filters'
    );
    expect(text).not.toContain('may still exist');
    expect(text).not.toContain('would not have been seen');
  });

  test('to + subject + window: no subject step after the scan read the whole window', async () => {
    const { result, calls } = await run({
      to: 'nobody-at-all',
      subject: 'invoice',
      receivedAfter: day(2700),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(
      calls.some((c) =>
        /^receivedDateTime ge \S+ and contains\(subject/.test(c.$filter || '')
      )
    ).toBe(false);
    expect(strategies(result)).not.toContain('single-term-subject');
  });

  test('no window, a mailbox smaller than the scan: every message was checked', async () => {
    const small = BOX.slice(0, 120);
    const { result, text } = await run(
      { to: 'nobody-at-all', unreadOnly: true, count: 5 },
      {},
      small
    );

    expect(result.isError).toBeUndefined();
    expect(strategies(result)).not.toContain('boolean-filters-only');
    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — all 120 messages were checked, and none matched'
    );
    expect(text).toContain(DEFINITIVE);
    expect(text).not.toContain('may still exist');
  });

  test('a window with no messages in it: says so, and reads nothing else', async () => {
    const { result, text, calls } = await run({
      to: 'nobody-at-all',
      receivedBefore: day(-10),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — there were no messages in the date window to check'
    );
    expect(text).not.toContain('may still exist');
  });

  test('control: a scan that hit its limit still leaves the window partly unchecked', async () => {
    const { result, text } = await run({
      to: 'nobody-at-all',
      receivedAfter: day(2000),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(text).toContain('the scan stopped at its limit of 500');
    expect(text).toContain('may still exist');
    expect(text).not.toContain('none matched');
  });
});

describe('a narrowing read stopped by a failed follow-up page reads as the failure only (#413 wave N review)', () => {
  /** Fail the `k`th follow-up (nextLink) request (1-based) with `error`. */
  const failNextPage = (k, error) => {
    let seen = 0;
    return {
      fail: (_i, _p, endpoint) =>
        isNextPage(_p, endpoint) && ++seen === k ? error : null,
    };
  };

  test('$search + receivedBefore, rows dropped by the window, page 2 fails: the subject step fills `count` (#413)', async () => {
    const { result, text, meta } = await run(
      { query: 'invoice', receivedBefore: day(2900), count: 20 },
      { ...PAGED, ...failNextPage(1, graphError(500, 'X')) }
    );

    expect(result.isError).toBeUndefined();
    // Fewer than 20 kept before the failure, so the later steps ran, as in
    // v3.14.2, and their matches are merged (#413).
    expect(result._meta.returned).toBe(20);
    expect(meta.incomplete).toBe(true);
    expect(meta.narrowedCandidates).toBeUndefined();
    expect(text.match(/Partial coverage/g)).toHaveLength(1);
    expect(text).toContain('A request to Microsoft Graph failed (500 X)');
  });

  test('$search + receivedBefore, nothing kept before page 2 fails: the failure, not "raise count"', async () => {
    // "zebra" in every body but in no subject or preview: only `$search`
    // finds it, so no later step matches anything.
    // The window holds 701 messages, more than the local scan reads.
    const box = Array.from({ length: 1200 }, (_, i) =>
      Object.assign(msg({ id: `z${i}`, date: day(i), body: 'zebra' }), {
        bodyPreview: 'nothing',
      })
    );
    const { result, text, meta } = await run(
      { query: 'zebra', receivedBefore: day(700), count: 20 },
      { ...PAGED, ...failNextPage(1, graphError(500, 'X')) },
      box
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(0);
    expect(meta.incomplete).toBe(true);
    expect(text).toMatch(/^Search incomplete: .*\(500 X\)/);
    expect(text).toContain('- Run the search again');
    // The `$search` read the failure stopped: not "more beyond that page".
    expect(text).not.toContain('applied locally to the 50 messages');
    expect(text).not.toContain('beyond what `$search` paging can reach');
  });

  test('query + from (structured read), page 2 fails: the single-term from step runs too (#413)', async () => {
    const { result, text, meta } = await run(
      { from: 'bob', query: 'invoice', count: 50 },
      failNextPage(1, graphError(500, 'X'))
    );

    expect(result.isError).toBeUndefined();
    // The structured read's matches, merged with the from step's newest and
    // oldest pages (v3.14.2 went on to that step after the failure).
    expect(result._meta.returned).toBe(43);
    expect(meta.incomplete).toBe(true);
    expect(text).toContain('A request to Microsoft Graph failed (500 X)');
    expect(text).toContain('the newest and the oldest');
  });
});

describe('a complete scan settles only the filters it matches exactly (#413 wave N review)', () => {
  const WINDOW_NONE =
    'every message in the date window was checked, so no message in that window matches these filters';
  const BODY_ONLY =
    'All folders were searched, but `query` was matched locally against the subject, preview and sender only, so a match only in a message body may still exist';

  test.each([
    ['to (a label)', { to: 'nobody-at-all' }],
    ['to (a name)', { to: 'Nobody' }],
    ['to (an address)', { to: 'x@nowhere.example' }],
    ['to (a domain)', { to: 'nowhere.example' }],
    ['to (an @domain)', { to: '@nowhere.example' }],
    ['to + from', { to: 'nobody-at-all', from: 'bob' }],
    ['to + subject', { to: 'nobody-at-all', subject: 'invoice' }],
    ['to + hasAttachments', { to: 'nobody-at-all', hasAttachments: true }],
    ['to + unreadOnly', { to: 'nobody-at-all', unreadOnly: true }],
  ])(
    '%s, the whole window scanned: definitive for the window',
    async (_n, args) => {
      const { result, text, meta } = await run({
        ...args,
        receivedAfter: day(2700),
        count: 5,
      });

      expect(result.isError).toBeUndefined();
      expect(text).toContain(WINDOW_NONE);
      expect(text).not.toContain('may still exist');
      expect(meta.narrowedCandidates).toBeUndefined();
    }
  );

  // "zebra" fills the bodies (and previews) of the 300 newest messages, so
  // `$search` never reaches the window; one message in the window has it in
  // its body only, beyond the preview.
  const ZEBRA = Array.from({ length: 600 }, (_, i) => {
    const m = msg({
      id: `z${i}`,
      date: day(i),
      body: i >= 300 || i === 110 ? 'zebra' : 'nothing',
    });
    if (i === 110) m.bodyPreview = 'nothing';
    return m;
  });
  const window = { receivedAfter: day(100), receivedBefore: day(130) };

  test('query + window, $search never reached it: not definitive, the narrowing advice stays', async () => {
    const { result, text, meta } = await run(
      { query: 'zebra', ...window, count: 5 },
      PAGED,
      ZEBRA
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(0);
    expect(text).not.toContain(WINDOW_NONE);
    expect(text).not.toContain('no message in this mailbox matches');
    expect(text).toContain('so a match may still exist');
    expect(text).toContain(
      '`query` was matched locally after the server-side filter came back empty — the subject, preview and sender of all 31 messages in the date window were checked, and none matched'
    );
    expect(text).toContain('applied locally to the 250 messages');
    expect(meta.partialCoverage).toBe(true);
  });

  test('query + window, $search refused: says a body-only match may still exist', async () => {
    const { result, text, meta } = await run(
      { query: 'zebra', ...window, count: 5 },
      failWhen((p) => Boolean(p.$search), graphError(400, 'SearchWithFilter')),
      ZEBRA
    );

    expect(result.isError).toBeUndefined();
    expect(text).not.toContain(WINDOW_NONE);
    expect(text).toContain(BODY_ONLY);
    expect(meta.partialCoverage).toBe(true);
  });

  test('to + query + window: not definitive', async () => {
    const { result, text } = await run(
      { to: 'nobody-at-all', query: 'zebra', ...window, count: 5 },
      {},
      ZEBRA
    );

    expect(result.isError).toBeUndefined();
    expect(text).not.toContain(WINDOW_NONE);
    expect(text).toContain('may still exist');
    // The subject/preview/sender limit is `query`'s, not the `to` check's (N2).
    expect(text).toContain(
      'all 31 messages in the date window were checked (`query` only against their subject, preview and sender)'
    );
  });

  test('a windowed scan Graph refused falls back to recent mail: the count is the mailbox, not the window', async () => {
    const { result, text } = await run(
      { to: 'nobody-at-all', receivedAfter: day(50), count: 5 },
      { noSort: true },
      BOX.slice(0, 120)
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — all 120 messages were checked, and none matched'
    );
    expect(text).not.toContain('120 messages in the date window');
  });

  test('a scan Graph stopped paging early (hasMore) is not complete', async () => {
    const inner = makeGraph(BOX.slice(0, 120));
    callGraphAPIPaginated.mockImplementation(async (...a) => {
      const out = await inner(...a);
      const p = a[3] || {};
      // The scan's read stops at 100 rows with Graph saying there is more
      // (a repeated nextLink, utils/graph-api.js).
      if (p.$orderby && /^receivedDateTime ge \S+$/.test(p.$filter || '')) {
        return { value: out.value.slice(0, 40), hasMore: true };
      }
      return out;
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      to: 'nobody-at-all',
      receivedAfter: day(50),
      count: 5,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(text).not.toContain(WINDOW_NONE);
    expect(text).not.toContain('none matched');
    expect(text).toContain('may still exist');
  });
});

describe('a scan that stopped at its limit: narrowing advice, not "raise count" (#368)', () => {
  const isDateOnly = (p) =>
    p.$orderby &&
    /^receivedDateTime ge \S+$/.test(p.$filter || '') &&
    Number(p.$top) < 50;
  const ENV =
    'The limit is the `OUTLOOK_SEARCH_SCAN_LIMIT` setting, which the user can raise';

  test('all folders + window: no date-only re-read, narrow with a window or a folder', async () => {
    const { result, text, calls } = await run({
      to: 'nobody-at-all',
      receivedAfter: day(2000),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(calls.some(isDateOnly)).toBe(false);
    expect(result._meta.searchMetadata.strategiesAttempted).not.toContain(
      'boolean-filters-only'
    );
    expect(text).toContain(
      `\`to\` was matched locally after the server-side filter came back empty — 500 recent messages examined; the scan stopped at its limit of 500, so older mail was not checked. To reach it, set \`receivedBefore: "2021-11-05T00:00:00Z"\` (UTC; that second is included, so the last email may appear again) or name a \`folder\`. ${ENV}`
    );
    expect(text).toContain('may still exist');
    expect(text).not.toMatch(/raise `count`|Raise `count`/);
    expect(text).not.toContain(DEFINITIVE);
  });

  test('one folder, no window: narrow with a window; no folder advice', async () => {
    const { result, text } = await run({
      to: 'nobody-at-all',
      searchAllFolders: false,
      folder: 'inbox',
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      `— 500 recent messages examined; the scan stopped at its limit of 500, so older mail was not checked. To reach it, set \`receivedBefore: "2021-11-05T00:00:00Z"\` (UTC; that second is included, so the last email may appear again). ${ENV}`
    );
    expect(text).toContain('Try `searchAllFolders: true`');
    expect(text).not.toMatch(/raise `count`|Raise `count`/);
    expect(text).not.toContain('name a `folder`');
    expect(text).not.toContain(DEFINITIVE);
  });

  test('one folder + window: no date-only re-read either', async () => {
    const { result, text, calls } = await run({
      to: 'nobody-at-all',
      searchAllFolders: false,
      folder: 'inbox',
      receivedAfter: day(2000),
      count: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(calls.some(isDateOnly)).toBe(false);
    expect(text).not.toMatch(/raise `count`|Raise `count`/);
    expect(text).toContain(ENV);
  });

  test('with matches: the partial-coverage note gives the same advice', async () => {
    const { result, text } = await run({ to: 'me@live.com', count: 5 });

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(5);
    expect(text).toContain(
      `> **Partial coverage**: matched locally within the 500 most recent messages; the scan stopped at its limit of 500, so older mail was not checked. To reach it, set \`receivedBefore: "2023-03-15T00:00:00Z"\` (UTC; that second is included, so the last email may appear again) or name a \`folder\`. ${ENV}.`
    );
  });

  test('control: with a boolean filter the date step reads a narrower set, so it still runs', async () => {
    const { result } = await run({
      to: 'nobody-at-all',
      receivedAfter: day(2000),
      unreadOnly: true,
      count: 5,
    });

    expect(result._meta.searchMetadata.strategiesAttempted).toContain(
      'boolean-filters-only'
    );
  });
});

describe('the local `to` match is never narrower than Graph’s (wave N review)', () => {
  // 120 messages to other@corp.com; one in the window went to a subdomain.
  const SUB = Array.from({ length: 120 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      to: i === 80 ? 'alice@mail.example.com' : 'other@corp.com',
    })
  );

  test.each([['@example.com'], ['example.com']])(
    'to %s finds the subdomain recipient, not "no message in that window matches"',
    async (to) => {
      const { result, ids, text } = await run(
        { to, receivedAfter: day(50), count: 5 },
        {},
        SUB
      );

      expect(result.isError).toBeUndefined();
      expect(ids).toEqual(['d80']);
      expect(text).not.toContain('no message in that window matches');
    }
  );
});

describe('a refused windowed scan that stopped at its limit: no date advice (#368)', () => {
  const ENV = '`OUTLOOK_SEARCH_SCAN_LIMIT`';
  const box = BOX.slice(0, 700);

  test('all folders: a folder, or the user raises the limit', async () => {
    const { result, text } = await run(
      { to: 'nobody-at-all', receivedAfter: day(50), count: 5 },
      { noSort: true },
      box
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      'the scan stopped at its limit of 500, so older mail was not checked. Graph refused the date window for this scan, so a date filter won’t reach it: name a `folder` to narrow the search, or the user can raise the limit with the `OUTLOOK_SEARCH_SCAN_LIMIT` setting'
    );
    expect(text).not.toContain('`receivedBefore: "');
  });

  test('one folder: only the setting', async () => {
    const { result, text } = await run(
      {
        to: 'nobody-at-all',
        receivedAfter: day(50),
        count: 5,
        searchAllFolders: false,
        folder: 'inbox',
      },
      { noSort: true },
      box
    );

    expect(result.isError).toBeUndefined();
    expect(text).toContain(
      'Graph refused the date window for this scan, so a date filter won’t reach it: the user can raise the limit with the `OUTLOOK_SEARCH_SCAN_LIMIT` setting'
    );
    expect(text).not.toContain('name a `folder`');
    expect(text).not.toContain('`receivedBefore: "');
  });

  test('with matches: the partial-coverage note says the same', async () => {
    const { result, text } = await run(
      { to: 'me@live.com', receivedAfter: day(50), count: 5 },
      { noSort: true },
      box
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(5);
    // The note, not the footer: more matches than `count` were found, and
    // the footer's advice for those is its own.
    const note = text.split('> **Partial coverage**')[1];
    expect(note).toContain('Graph refused the date window for this scan');
    expect(note).toContain(ENV);
    expect(note).not.toContain('receivedBefore');
  });
});

describe('a display name with a dot is a name, not a domain (#413 ninth pass, N1)', () => {
  const WINDOW_NONE = 'no message in that window matches';
  // 120 messages; three in the window are to and from dotted display names.
  const NAMED = {
    80: ['J. Smith', 'jsmith@corp.com'],
    90: ['Acme Co.', 'hello@acme-mail.net'],
    100: ['M.J. Watson', 'mj@w.org'],
  };
  const DOTTED = Array.from({ length: 120 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      ...(NAMED[i]
        ? {
            toName: NAMED[i][0],
            to: NAMED[i][1],
            fromName: NAMED[i][0],
            from: NAMED[i][1],
          }
        : { to: 'other@corp.com' }),
    })
  );
  const cases = [
    ['J. Smith', 'd80'],
    ['j. smith', 'd80'],
    ['Acme Co.', 'd90'],
    ['M.J. Watson', 'd100'],
  ];

  test.each(cases)(
    'to %s, all folders + window: found, never "no message in that window matches"',
    async (to, id) => {
      const { result, ids, text } = await run(
        { to, receivedAfter: day(50), count: 5 },
        {},
        DOTTED
      );

      expect(result.isError).toBeUndefined();
      expect(ids).toEqual([id]);
      expect(text).not.toContain(WINDOW_NONE);
    }
  );

  test.each(cases)('to %s in one folder + window: found', async (to, id) => {
    const { ids } = await run(
      { to, searchAllFolders: false, receivedAfter: day(50), count: 5 },
      {},
      DOTTED
    );

    expect(ids).toEqual([id]);
  });

  test.each(cases)('from %s + window: found', async (from, id) => {
    const { result, ids, text } = await run(
      { from, receivedAfter: day(50), count: 5 },
      {},
      DOTTED
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual([id]);
    expect(text).not.toContain(WINDOW_NONE);
  });

  test('from + to, both dotted names, the to scan narrowing by from: found', async () => {
    const { ids, text } = await run(
      { to: 'J. Smith', from: 'J. Smith', receivedAfter: day(50), count: 5 },
      {},
      DOTTED
    );

    expect(ids).toEqual(['d80']);
    expect(text).not.toContain(WINDOW_NONE);
  });

  test('a dotted name nobody has: the complete scan still settles the window', async () => {
    const { result, text } = await run(
      { to: 'Q. Nobody', receivedAfter: day(50), count: 5 },
      {},
      DOTTED
    );

    expect(result._meta.returned).toBe(0);
    expect(text).toContain(WINDOW_NONE);
  });
});

describe('the local-scan note credits the result to every filter, not just `to` (#413 ninth pass, N2)', () => {
  test('to + subject, every message matches `to`: "none matched every filter"', async () => {
    const { result, text } = await run(
      {
        to: 'me@live.com',
        subject: 'zzqqxx',
        searchAllFolders: false,
        count: 3,
      },
      {},
      BOX.slice(0, 120)
    );

    expect(result._meta.returned).toBe(0);
    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — all 120 messages were checked, and none matched every filter'
    );
  });

  test('to + unreadOnly: "none matched every filter"', async () => {
    const { text } = await run(
      { to: 'nobody-at-all', unreadOnly: true, count: 5 },
      {},
      BOX.slice(0, 120)
    );

    expect(text).toContain(
      'all 120 messages were checked, and none matched every filter'
    );
  });

  test('to alone: plain "none matched"', async () => {
    const { text } = await run(
      { to: 'nobody-at-all', receivedAfter: day(2700), count: 5 },
      {}
    );

    expect(text).toContain(
      'all 300 messages in the date window were checked, and none matched'
    );
    expect(text).not.toContain('none matched every filter');
  });

  test('to + query: the subject/preview/sender limit is `query`’s, not the `to` check’s', async () => {
    const ZEBRA = Array.from({ length: 600 }, (_, i) =>
      msg({ id: `z${i}`, date: day(i), body: i >= 300 ? 'zebra' : 'nothing' })
    );
    const { text } = await run(
      {
        to: 'nobody-at-all',
        query: 'zebra',
        receivedAfter: day(100),
        receivedBefore: day(130),
        count: 5,
      },
      {},
      ZEBRA
    );

    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — all 31 messages in the date window were checked (`query` only against their subject, preview and sender), and none matched every filter'
    );
    expect(text).not.toContain('the subject, preview and sender of all 31');
  });

  test('query alone keeps its own wording', async () => {
    const ZEBRA = Array.from({ length: 600 }, (_, i) =>
      msg({ id: `z${i}`, date: day(i), body: i >= 300 ? 'zebra' : 'nothing' })
    );
    const { text } = await run(
      {
        query: 'zebra',
        receivedAfter: day(100),
        receivedBefore: day(130),
        count: 5,
      },
      PAGED,
      ZEBRA
    );

    expect(text).toContain(
      '`query` was matched locally after the server-side filter came back empty — the subject, preview and sender of all 31 messages in the date window were checked, and none matched'
    );
    expect(text).not.toContain('none matched every filter');
  });
});

describe('a windowed scan that a failure or Graph stopped: no date-only re-read (#413 ninth pass, S1r)', () => {
  const isDateOnly = (p) =>
    p.$orderby &&
    /^receivedDateTime ge \S+$/.test(p.$filter || '') &&
    Number(p.$top) < 50;
  const failScanPage = (k, error) => ({
    failPage: (_i, params) => (isScan(params) ? { page: k, error } : null),
  });
  const throttled = () =>
    Object.assign(graphError(429, 'TooManyRequests'), { retryAfter: 120 });
  const onlyTheFailure = (result, text, calls) => {
    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(0);
    expect(calls.some(isDateOnly)).toBe(false);
    expect(result._meta.searchMetadata.strategiesAttempted).not.toContain(
      'boolean-filters-only'
    );
    expect(text).not.toContain('raise `count`');
    expect(text).not.toContain('applied locally to the');
    expect(text).toContain('before a failed request stopped the scan');
  };

  test.each([
    ['500', graphError(500, 'InternalServerError'), '- Run the search again'],
    ['400', graphError(400, 'BadRequest'), 'narrow'],
    ['429', throttled(), 'wait at least that long'],
  ])(
    'the live repro (%s on the scan’s second page, count 5): the failure and its next step only',
    async (_n, error, next) => {
      const { result, text, calls } = await run(
        { to: 'nobody-at-all', receivedAfter: day(2000), count: 5 },
        failScanPage(1, error)
      );

      onlyTheFailure(result, text, calls);
      expect(text).toContain(next);
      // The refused lambda, then the scan: nothing re-read.
      expect(calls).toHaveLength(2);
    }
  );

  test('count 50: the same 50 rows are not read again', async () => {
    const { result, text, calls } = await run(
      { to: 'nobody-at-all', receivedAfter: day(2000), count: 50 },
      failScanPage(1, graphError(500, 'InternalServerError'))
    );

    onlyTheFailure(result, text, calls);
    expect(text).not.toContain('`receivedBefore: "');
  });

  test('a scan Graph cut short (repeated nextLink): no date-only re-read', async () => {
    const inner = makeGraph(BOX);
    const calls = [];
    callGraphAPIPaginated.mockImplementation(async (...a) => {
      const p = a[3] || {};
      calls.push(p);
      const out = await inner(...a);
      if (isScan(p) && Number(p.$top) === 51) {
        return { value: out.value.slice(0, 40), hasMore: true };
      }
      return out;
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      to: 'nobody-at-all',
      receivedAfter: day(2000),
      count: 5,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(calls.some(isDateOnly)).toBe(false);
    expect(text).toContain('where Graph stopped returning pages');
    expect(text).not.toContain('raise `count`');
    expect(text).not.toContain('applied locally to the');
  });

  test('control: with a boolean filter the narrower date-only read still runs', async () => {
    const { calls } = await run(
      {
        to: 'nobody-at-all',
        unreadOnly: true,
        receivedAfter: day(2000),
        count: 5,
      },
      failScanPage(1, graphError(500, 'InternalServerError'))
    );

    expect(calls.some((c) => /isRead eq false/.test(c.$filter || ''))).toBe(
      true
    );
  });
});

describe('a scan Graph cut short says so, with matches or with none read (#413 ninth pass, N3)', () => {
  /** The scan's read stops at `keep` rows with Graph saying there is more. */
  async function runCutShort(args, keep) {
    const inner = makeGraph(BOX);
    callGraphAPIPaginated.mockImplementation(async (...a) => {
      const p = a[3] || {};
      const out = await inner(...a);
      if (isScan(p) && Number(p.$top) >= 50) {
        return { value: out.value.slice(0, keep), hasMore: true };
      }
      return out;
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      ...args,
    });
    return { result, text: result.content[0].text };
  }

  test('the live repro: matches from a cut-short windowed scan are marked partial', async () => {
    const { result, text } = await runCutShort(
      { to: 'me@live.com', receivedAfter: day(2900), count: 50 },
      38
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(38);
    expect(result._meta.searchMetadata.partialCoverage).toBe(true);
    expect(text).toContain(
      '> **Partial coverage**: matched locally within the 38 most recent messages in the date window, where Graph stopped returning pages, so older matches were not seen; to reach them, set `receivedBefore: "2023-02-10T00:00:00Z"` (UTC; that second is included, so the last email may appear again), or run the search again.'
    );
  });

  test('no window: the same note, without "in the date window"', async () => {
    const { text } = await runCutShort({ to: 'me@live.com', count: 5 }, 20);

    expect(text).toContain(
      'matched locally within the 20 most recent messages, where Graph stopped returning pages'
    );
  });

  test('one folder, nothing read before Graph stopped: says a match may still exist', async () => {
    const { result, text } = await runCutShort(
      { to: 'nobody-at-all', searchAllFolders: false, count: 5 },
      0
    );

    expect(result._meta.returned).toBe(0);
    expect(result._meta.searchMetadata.partialCoverage).toBe(true);
    expect(text).toContain(
      '`to` was matched locally after the server-side filter came back empty — Graph stopped returning pages before any message was read, so a match may still exist'
    );
  });

  test('control: a complete scan with matches gets no partial-coverage note', async () => {
    const { result, text } = await run(
      { to: 'me@live.com', receivedAfter: day(2990), count: 50 },
      {}
    );

    expect(result._meta.returned).toBeGreaterThan(0);
    expect(text).not.toContain('Partial coverage');
  });
});

// #413 tenth pass, O2: S1r skipped the date-only read after any stopped
// windowed scan. With `count` above the rows the scan read (100 against one
// 51-row page), that read was the only one of rows 52..count, so mail there
// was lost. It now runs unless the scan already read `count` rows; the
// failure note stays, with no advice to raise `count`.
describe('a stopped windowed scan that read fewer than `count` rows (#413 O2)', () => {
  // 300 messages, one a day; the recipient only on days 200–248, which are
  // rows 52–100 newest first (the scan reads 51 to a page, #436).
  const BOX300 = Array.from({ length: 300 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: `Note ${i}`,
      to: i >= 200 && i <= 248 ? 'target@empresio.com' : 'me@live.com',
    })
  );
  const isDateOnly = (p) =>
    p.$orderby &&
    /^receivedDateTime ge \S+$/.test(p.$filter || '') &&
    p.$top !== undefined &&
    !String(p.endpoint).startsWith('NEXT');
  /** Fail page 2 of the scan (request 1, after the refused lambda) only. */
  const failScanPage2 = (error) => ({
    failPage: (n, params) =>
      n === 1 && isScan(params) ? { page: 1, error } : null,
  });
  const LEAD_500 =
    'Search incomplete: a request to Microsoft Graph failed (500 InternalServerError)';
  const NOTE_500 =
    '> **Partial coverage**: A request to Microsoft Graph failed (500 InternalServerError), so these results may be incomplete. Run the search again.';

  test('count 100, a 500 on the scan’s second page: rows 52–100 are still read', async () => {
    const { result, text, ids, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 100 },
      failScanPage2(graphError(500, 'InternalServerError')),
      BOX300
    );

    expect(result.isError).toBeUndefined();
    expect(calls.filter(isDateOnly)).toHaveLength(2); // the scan, the re-read
    expect(ids).toHaveLength(49);
    expect(ids[0]).toBe('d248');
    expect(ids[48]).toBe('d200');
    expect(text).toContain(NOTE_500);
    expect(text).not.toMatch(/raise `count`/i);
  });

  test('count 100 and no match anywhere: the failure and its next step, no "raise `count`"', async () => {
    const { result, text, calls } = await run(
      { to: 'nobody-at-all', receivedAfter: day(0), count: 100 },
      failScanPage2(graphError(500, 'InternalServerError')),
      BOX300
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(0);
    expect(calls.filter(isDateOnly)).toHaveLength(2);
    expect(text).toContain(LEAD_500);
    expect(text).toContain('- Run the search again');
    expect(text).not.toMatch(/raise `count`/i);
    expect(text).not.toContain(DEFINITIVE);
  });

  test('count 30, Graph cut the scan short at 20 rows: the re-read runs, without "raise `count`"', async () => {
    const inner = makeGraph(BOX300);
    const calls = [];
    callGraphAPIPaginated.mockImplementation(async (...a) => {
      const p = a[3] || {};
      calls.push(p);
      const out = await inner(...a);
      if (isScan(p) && Number(p.$top) === 51) {
        return { value: out.value.slice(0, 20), hasMore: true };
      }
      return out;
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      to: 'nobody-at-all',
      receivedAfter: day(0),
      count: 30,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    // The scan's 51-row read, then the date-only read of 30.
    expect(calls.filter(isDateOnly).map((p) => p.$top)).toEqual([51, 30]);
    expect(text).toContain('where Graph stopped returning pages');
    expect(text).not.toMatch(/raise `count`/i);
  });

  test('control: count 50, the scan read 51 rows, so nothing is re-read', async () => {
    const { calls } = await run(
      { to: 'nobody-at-all', receivedAfter: day(0), count: 50 },
      failScanPage2(graphError(500, 'InternalServerError')),
      BOX300
    );

    expect(calls).toHaveLength(2);
  });
});

// #413 tenth pass, O2's other shape: the scan matched on its first page, then
// a later page failed with fewer than `count` matches found. The scan's
// matches came back alone; v3.14.2's date-only step read on. That step now
// runs, and its matches are merged with the scan's (by ID, newest first, at
// most `count`), under the failure's partial-coverage note.
describe('a failed scan page with too few matches: the date/boolean step still runs (#413)', () => {
  const TARGET = 'target@empresio.com';
  /** 300 messages, one a day; `to` TARGET on `targets`, unread on `unread`. */
  const box = (targets, unread = []) =>
    Array.from({ length: 300 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        subject: `Note ${i}`,
        to: targets.includes(i) ? TARGET : 'me@live.com',
        isRead: !unread.includes(i),
      })
    );
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
  const desc = (list) => [...list].sort((x, y) => y - x).map((n) => `d${n}`);
  const err500 = () => graphError(500, 'InternalServerError');
  /** Fail page 2 of the scan (request 1, after the refused lambda). */
  const scanPage2 = (more = {}) => ({
    failPage: (n, params) =>
      n === 1 && isScan(params) ? { page: 1, error: err500() } : null,
    ...more,
  });
  const NOTE_500 =
    '> **Partial coverage**: A request to Microsoft Graph failed (500 InternalServerError)';

  test('count 100: the step finds rows 52–100, merged with page 1’s matches', async () => {
    const targets = [...range(295, 299), ...range(200, 248)];
    const { result, text, ids, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 100 },
      scanPage2(),
      box(targets)
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(targets)); // 54, no duplicates, newest first
    expect(text).toContain(NOTE_500);
    expect(result._meta.searchMetadata.incomplete).toBe(true);
    expect(calls).toHaveLength(3); // lambda, scan, date-only step
  });

  test('count 10 with unreadOnly: the boolean step reaches unread mail deeper down, merged', async () => {
    const targets = [298, 299, ...range(200, 207)];
    const { result, text, ids } = await run(
      { to: 'empresio', unreadOnly: true, receivedAfter: day(0), count: 10 },
      scanPage2(),
      box(targets, targets)
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(targets));
    expect(text).toContain(NOTE_500);
  });

  test('the merge is capped at `count`', async () => {
    const targets = [298, 299, ...range(190, 207)];
    const { result, ids } = await run(
      { to: 'empresio', unreadOnly: true, receivedAfter: day(0), count: 10 },
      scanPage2(),
      box(targets, targets)
    );

    expect(ids).toEqual(desc(targets).slice(0, 10));
    expect(result._meta.hasMore).toBe(true);
  });

  test('the step finds nothing new: the scan’s matches alone, with the failure note', async () => {
    // Twelve newer unread non-targets fill the step's 10 rows.
    const unread = [...range(288, 299), 259, 260];
    const { result, text, ids } = await run(
      { to: 'empresio', unreadOnly: true, receivedAfter: day(0), count: 10 },
      scanPage2(),
      box([259, 260], unread)
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d260', 'd259']);
    expect(text).toContain(NOTE_500);
    expect(text).not.toMatch(/raise `count`/i);
  });

  test('every later request fails: the scan’s matches, without extra retries', async () => {
    const { result, text, ids, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 100 },
      scanPage2({ fail: (n) => (n >= 2 ? err500() : null) }),
      box([...range(295, 299), ...range(200, 248)])
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(range(295, 299)));
    expect(text).toContain(NOTE_500);
    expect(calls.length).toBeLessThanOrEqual(4);
  });

  test('an outage from the first request still ends early', async () => {
    const { result, text, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 100 },
      { fail: () => err500() },
      box(range(200, 248))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('no request to Microsoft Graph succeeded');
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  test('a scan Graph cut short with matches: the date-only read runs, merged', async () => {
    // Targets on days 295–299 (the scan's 20 rows) and 271–275 (rows 25–29).
    const targets = [...range(295, 299), ...range(271, 275)];
    const inner = makeGraph(box(targets));
    const calls = [];
    callGraphAPIPaginated.mockImplementation(async (...a) => {
      const p = a[3] || {};
      calls.push(p);
      const out = await inner(...a);
      if (isScan(p) && Number(p.$top) === 51) {
        return { value: out.value.slice(0, 20), hasMore: true };
      }
      return out;
    });
    const result = await handleSearchEmails({
      searchAllFolders: true,
      to: 'empresio',
      receivedAfter: day(0),
      count: 30,
    });
    const text = result.content[0].text;
    const ids = [...text.matchAll(/ID: `?(d\d+)/g)].map((m) => m[1]);

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(targets));
    expect(
      calls.filter((p) => Number(p.$top) === 30 && p.$orderby)
    ).toHaveLength(1);
    expect(text).toContain('where Graph stopped returning pages');
  });

  test('a refused window (the scan read recent mail): the date-only read runs, merged', async () => {
    const targets = [...range(295, 299), ...range(200, 248)];
    const refused = graphError(400, 'InefficientFilter');
    const { result, text, ids, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 100 },
      {
        // Request 1 is the windowed scan; request 2 the recent-mail scan.
        fail: (n) => (n === 1 ? refused : null),
        failPage: (n, params) =>
          n === 2 && isScan(params) ? { page: 1, error: err500() } : null,
      },
      box(targets)
    );

    expect(result.isError).toBeUndefined();
    expect(calls[2].$filter).toBeUndefined(); // the scan without the window
    expect(ids).toEqual(desc(targets));
    expect(text).toContain(NOTE_500);
  });

  test('a stopped `query` scan with too few matches: the date-only read runs, merged', async () => {
    // `query` "alice" is the sender's name: Graph refuses `$search`, the
    // subject filter misses it, the local scan finds it. Fail its page 2.
    let scans = 0;
    const { result, text, ids } = await run(
      { query: 'alice', receivedAfter: day(0), count: 100 },
      {
        fail: (_n, params) =>
          params.$search ? graphError(400, 'SearchWithFilter') : null,
        failPage: (_n, params) =>
          isScan(params) && scans++ === 0 ? { page: 1, error: err500() } : null,
      },
      box([])
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(range(200, 299)));
    expect(text).toContain(NOTE_500);
  });

  test('control: the scan already found `count` matches, so nothing more is read', async () => {
    const { ids, calls } = await run(
      { to: 'empresio', receivedAfter: day(0), count: 10 },
      scanPage2(),
      box(range(280, 299))
    );

    expect(ids).toEqual(desc(range(290, 299)));
    expect(calls).toHaveLength(2);
  });
});

// Wave P review: with `to` and `query`, a `to` scan a failed page stopped
// counted as "scanned already", so the `query` scan never read again. In
// v3.14.2 the thrown scan left nothing recorded and the `query` scan read the
// mailbox once more, recovering from a transient failure. It now reads again
// after a stopped scan, merged with what the first one kept; #419's outage
// rule still ends the search early.
describe('to + query after a stopped `to` scan: the `query` scan reads again (#413)', () => {
  const TARGET = 'target@empresio.com';
  const box = (targets) =>
    Array.from({ length: 300 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        subject: `Note ${i}`,
        to: targets.includes(i) ? TARGET : 'me@live.com',
      })
    );
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
  const desc = (list) => [...list].sort((x, y) => y - x).map((n) => `d${n}`);
  const err500 = () => graphError(500, 'InternalServerError');
  /** Fail page 2 of the first scan (the `to` scan) only. */
  const firstScanPage2 = (more = {}) => {
    let scans = 0;
    return {
      failPage: (_n, params) =>
        isScan(params) && scans++ === 0 ? { page: 1, error: err500() } : null,
      ...more,
    };
  };
  // `query` "alice" is the sender's name: `$search` and the subject filter
  // miss it, so only a local scan answers it.
  const ARGS = { to: 'empresio', query: 'alice', count: 100 };
  const scanCalls = (calls) => calls.filter(isScan);

  test('no match in the rows the `to` scan read: the `query` scan finds the rest', async () => {
    const { result, text, ids, calls } = await run(
      ARGS,
      firstScanPage2(),
      box(range(200, 248))
    );

    expect(result.isError).toBeUndefined();
    expect(scanCalls(calls)).toHaveLength(2);
    expect(ids).toEqual(desc(range(200, 248)));
    expect(text).toContain('Partial coverage');
  });

  test('matches kept from the `to` scan are merged once, newest first', async () => {
    const targets = [...range(295, 299), ...range(200, 248)];
    const { result, ids } = await run(ARGS, firstScanPage2(), box(targets));

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(targets));
  });

  test('every later request fails: the `to` scan’s matches, in a few requests', async () => {
    // Every request after the `to` scan fails, the `query` scan included.
    let scanned = false;
    const { result, text, ids, calls } = await run(
      ARGS,
      firstScanPage2({
        fail: (_n, params) => {
          if (scanned) return err500();
          if (isScan(params)) scanned = true;
          return null;
        },
      }),
      box([...range(295, 299), ...range(200, 248)])
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(desc(range(295, 299)));
    expect(text).toContain('500 InternalServerError');
    expect(calls.length).toBeLessThanOrEqual(8);
  });

  test('an outage from the first request still ends early', async () => {
    const { result, text, calls } = await run(
      ARGS,
      { fail: () => err500() },
      box(range(200, 248))
    );

    expect(result.isError).toBe(true);
    expect(text).toContain('no request to Microsoft Graph succeeded');
    // The same requests as before this change (the `to` filter three
    // times, then the scan, which ends it): no second scan.
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(scanCalls(calls)).toHaveLength(1);
  });

  test('control: a `to` scan that read everything is not read again', async () => {
    const { calls } = await run(ARGS, {}, box(range(200, 248)));

    expect(scanCalls(calls)).toHaveLength(1);
  });
});

// #413 eleventh pass, P1: a single-term read a failed page cut short with
// fewer than `count` matches came back alone. v3.14.2 dropped that step and
// its later ones (above all the `to` scan) found more. Every failed-page shape
// here must return at least what v3.14.2's fallback returned. The oracle
// ports v3.14.2's later steps: the `to` scan (the newest 500 messages, every
// term matched locally with v3.14.2's matchers) and the single-term `from`
// read after a failed combined read (its newest `count` matches, then the
// oldest `count` when the newest fell short, narrowed locally).
describe('failed-page shapes find at least what v3.14.2 found (#413 eleventh pass, P1)', () => {
  const SCAN = 500;
  // 600 days. Bob on even days; "Invoice" on every third; the recipient on
  // every twentieth day below 400 and on days 560 and 580, so the from and
  // subject reads' first pages hold only a few matches.
  const BOX600 = Array.from({ length: 600 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: i % 3 === 0 ? `Invoice ${i}` : `Note ${i}`,
      from: i % 2 === 0 ? 'bob@corp.com' : 'alice@example.com',
      fromName: i % 2 === 0 ? 'Bob' : 'Alice',
      to: i % 20 === 0 && (i < 400 || i >= 560) ? 'me@live.com' : 'x@other.org',
    })
  );
  const newest = (list) =>
    [...list].sort(
      (a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime)
    );
  // v3.14.2's local matchers (main, email/search.js).
  const v3142 = {
    from: (m, v) => {
      const lower = v.toLowerCase();
      const addr = m.from.emailAddress.address.toLowerCase();
      const name = m.from.emailAddress.name.toLowerCase();
      if (v.startsWith('@') || (!v.includes('@') && v.includes('.'))) {
        return addr.includes(lower.startsWith('@') ? lower.slice(1) : lower);
      }
      if (v.includes('@')) return addr === lower;
      return name.includes(lower) || addr.includes(lower);
    },
    to: (m, v) =>
      m.toRecipients.some((r) =>
        `${r.emailAddress.address}\u0000${r.emailAddress.name}`
          .toLowerCase()
          .includes(v.toLowerCase())
      ),
    subject: (m, v) => m.subject.toLowerCase().includes(v.toLowerCase()),
  };
  const matchesAll = (m, terms) =>
    Object.entries(terms).every(([k, v]) => v3142[k](m, v));
  const v3142Scan = (terms, count) =>
    newest(BOX600)
      .slice(0, SCAN)
      .filter((m) => matchesAll(m, terms))
      .slice(0, count);
  // v3.14.2's single-term read of `term`: its newest `count` matches, then
  // the oldest `count` when those fell short, narrowed locally.
  const v3142TermRead = (term) => (terms, count) => {
    const all = newest(BOX600).filter((m) => v3142[term](m, terms[term]));
    const ok = (m) => matchesAll(m, terms);
    let got = all.slice(0, count).filter(ok);
    if (got.length < count && all.length > count) {
      const oldest = [...all].reverse().slice(0, count).filter(ok);
      got = newest([
        ...new Map([...got, ...oldest].map((m) => [m.id, m])).values(),
      ]);
    }
    return got.slice(0, count);
  };
  const isFromOnly = (p) =>
    Boolean(p.$orderby) &&
    /from\/emailAddress/.test(p.$filter || '') &&
    !/contains\(subject|toRecipients/.test(p.$filter || '');
  const isSubjectOnly = (p) =>
    Boolean(p.$orderby) &&
    /contains\(subject/.test(p.$filter || '') &&
    !/from\/emailAddress|toRecipients/.test(p.$filter || '');
  const isFromAndSubject = (p) =>
    Boolean(p.$orderby) &&
    /from\/emailAddress/.test(p.$filter || '') &&
    /contains\(subject/.test(p.$filter || '');

  const SHAPES = [
    // [name, terms, which read fails, v3.14.2's later step]
    [
      'from + to',
      { from: 'bob', to: 'me@live.com' },
      isFromOnly,
      (t, c) => v3142Scan(t, c),
    ],
    [
      'to + subject',
      { to: 'me@live.com', subject: 'invoice' },
      isSubjectOnly,
      (t, c) => v3142Scan(t, c),
    ],
    [
      // Graph takes both filters at once: the combined read fails, and
      // v3.14.2 went on to the single-term `from` read.
      'from + subject',
      { from: 'bob', subject: 'invoice' },
      isFromAndSubject,
      v3142TermRead('from'),
    ],
  ];
  const CASES = [];
  for (const [name, terms, fails, oracle] of SHAPES) {
    for (const count of [10, 50, 100]) {
      for (const status of [500, 503]) {
        CASES.push([name, count, status, terms, fails, oracle]);
      }
    }
  }

  test.each(CASES)(
    '%s, count %d, a %d on the read’s second page',
    async (_name, count, status, terms, fails, oracle) => {
      const error = graphError(
        status,
        status === 500 ? 'InternalServerError' : 'ServiceUnavailable'
      );
      // The first such read fails part-way, its pages half of `count`, so
      // it stops at every count.
      let stopped = false;
      const { result, ids } = await run(
        { ...terms, count },
        {
          failPage: (_n, params) => {
            if (!fails(params) || stopped) return null;
            stopped = true;
            return { page: 1, error, size: count / 2 };
          },
        },
        BOX600
      );
      const expected = oracle(terms, count).map((m) => m.id);
      const byId = new Map(BOX600.map((m) => [m.id, m]));

      expect(result.isError).toBeUndefined();
      expect(result._meta.searchMetadata.incomplete).toBe(true);
      // Every result matches every filter, at most `count`, no duplicates.
      expect(ids.every((id) => matchesAll(byId.get(id), terms))).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBeLessThanOrEqual(count);
      // At least v3.14.2's: all of them, unless `count` is already filled.
      expect(ids.length).toBeGreaterThanOrEqual(
        Math.min(count, expected.length)
      );
      if (ids.length < count) {
        expect(expected.filter((id) => !ids.includes(id))).toEqual([]);
      }
    }
  );

  test('the live repro: from + to, count 100, 500 on page 2 → the `to` scan’s matches merged', async () => {
    const terms = { from: 'bob', to: 'me@live.com' };
    const { result, text, ids } = await run(
      { ...terms, count: 100 },
      {
        failPage: (_n, params) =>
          isFromOnly(params)
            ? { page: 1, error: graphError(500, 'InternalServerError') }
            : null,
      },
      BOX600
    );

    // Days 580 and 560 from the from read; 380 down to 200 from the scan.
    expect(ids).toEqual(v3142Scan(terms, 100).map((m) => m.id));
    expect(ids.slice(0, 2)).toEqual(['d580', 'd560']);
    expect(result._meta.searchMetadata.incomplete).toBe(true);
    expect(text).toContain(
      '> **Partial coverage**: A request to Microsoft Graph failed (500 InternalServerError)'
    );
  });

  test('every later request fails too: the from read’s matches, without an outage error', async () => {
    let failed = false;
    const { result, ids, calls } = await run(
      { from: 'bob', to: 'me@live.com', count: 100 },
      {
        fail: () => (failed ? graphError(500, 'InternalServerError') : null),
        failPage: (_n, params) => {
          if (!isFromOnly(params)) return null;
          failed = true;
          return { page: 1, error: graphError(500, 'InternalServerError') };
        },
      },
      BOX600
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d580', 'd560']);
    expect(calls.length).toBeLessThanOrEqual(6);
  });

  test('an outage from the first request still ends early', async () => {
    const { result, calls } = await run(
      { from: 'bob', to: 'me@live.com', count: 100 },
      { fail: () => graphError(500, 'InternalServerError') },
      BOX600
    );

    expect(result.isError).toBe(true);
    expect(calls.length).toBeLessThanOrEqual(3);
  });
});

// The same for the combined step's `$search` and structured `query` reads
// (collectNarrowed): one a failed follow-up page cut short with fewer than
// `count` kept is held while the later steps run, then merged, so `query`
// with `from`, with `to` or with a window returns at least what v3.14.2's
// later steps returned (#413 eleventh pass follow-up). The oracle ports
// v3.14.2's later steps: the single-term `from` read (newest `count`, then
// the oldest `count`), the single-term `to` read (unsorted: Graph's oldest
// `count`), and the single-term subject read for `query` (its newest
// `count` in the window). Every case really fails a follow-up page.
describe('combined `query` reads cut short find at least what v3.14.2 found (#413)', () => {
  // 1,200 days. Bob, and the recipient, on every even day (600 each);
  // "Invoice" on every odd day; "Receipt" on every thirtieth day, so a
  // 50-row page of Bob's or the recipient's mail holds only 3 or 4.
  const BOXQ = Array.from({ length: 1200 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: `${i % 2 === 1 ? 'Invoice' : 'Note'}${i % 30 === 0 ? ' Receipt' : ''} ${i}`,
      from: i % 2 === 0 ? 'bob@corp.com' : 'alice@example.com',
      fromName: i % 2 === 0 ? 'Bob' : 'Alice',
      to: i % 2 === 0 ? 'me@live.com' : 'x@other.org',
    })
  );
  const t = (m) => Date.parse(m.receivedDateTime);
  const newest = (list) => [...list].sort((a, b) => t(b) - t(a));
  // v3.14.2's local matchers (main, email/search.js).
  const v3142 = {
    from: (m, v) =>
      `${m.from.emailAddress.name}\u0000${m.from.emailAddress.address}`
        .toLowerCase()
        .includes(v.toLowerCase()),
    to: (m, v) =>
      m.toRecipients.some((r) =>
        `${r.emailAddress.address}\u0000${r.emailAddress.name}`
          .toLowerCase()
          .includes(v.toLowerCase())
      ),
    query: (m, v) => {
      const hay = [
        m.subject,
        m.bodyPreview,
        m.from.emailAddress.address,
        m.from.emailAddress.name,
      ]
        .join(' ')
        .toLowerCase();
      return v
        .toLowerCase()
        .split(/\s+/)
        .every((w) => hay.includes(w));
    },
    subject: (m, v) => m.subject.toLowerCase().includes(v.toLowerCase()),
  };
  const inWindow = (args) => (m) =>
    (!args.receivedAfter || t(m) >= Date.parse(args.receivedAfter)) &&
    (!args.receivedBefore || t(m) <= Date.parse(args.receivedBefore));
  const all = (args) => (m) =>
    ['from', 'to', 'query'].every((k) => !args[k] || v3142[k](m, args[k])) &&
    inWindow(args)(m);
  const uniq = (list) =>
    newest([...new Map(list.map((m) => [m.id, m])).values()]);
  const ORACLES = {
    // The single-term `from` read, both ends, narrowed by `query`.
    'query + from': (args) => {
      const reads = newest(BOXQ).filter(
        (m) => v3142.from(m, args.from) && inWindow(args)(m)
      );
      let got = reads.slice(0, args.count).filter(all(args));
      if (got.length < args.count && reads.length > args.count) {
        got = uniq([
          ...got,
          ...[...reads].reverse().slice(0, args.count).filter(all(args)),
        ]);
      }
      return got.slice(0, args.count);
    },
    // Where Graph takes the recipient filter (Microsoft 365), the combined
    // read is structured; after it failed, v3.14.2's single-term `to` read
    // (unsorted, so Graph's oldest `count`) narrowed by `query`.
    'query + to': (args) =>
      newest(
        [...newest(BOXQ)]
          .reverse()
          .filter((m) => v3142.to(m, args.to) && inWindow(args)(m))
          .slice(0, args.count)
          .filter(all(args))
      ),
    // The single-term subject read for `query`, in the window.
    'query + window': (args) =>
      newest(BOXQ)
        .filter((m) => v3142.subject(m, args.query) && inWindow(args)(m))
        .slice(0, args.count),
  };
  const SHAPES = [
    ['query + from', { query: 'receipt', from: 'bob' }, {}],
    ['query + to', { query: 'receipt', to: 'me@live.com' }, { lambdaOk: true }],
    // `$search` is newest first; the window keeps only 5 of its first page.
    [
      'query + window',
      { query: 'invoice', receivedBefore: day(1110) },
      { noReceived: true },
    ],
  ];
  const CASES = [];
  for (const [name, terms, graphOpts] of SHAPES) {
    for (const count of [10, 50, 100]) {
      CASES.push([name, count, terms, graphOpts]);
    }
  }
  /** The first follow-up (nextLink) page fails with a 500. */
  const failFirstFollowUp = () => {
    const state = { injected: false };
    state.opts = {
      fail: (_n, _p, endpoint) => {
        if (state.injected || !String(endpoint).startsWith('http')) {
          return null;
        }
        state.injected = true;
        return graphError(500, 'InternalServerError');
      },
    };
    return state;
  };

  test.each(CASES)(
    '%s, count %d, a follow-up page fails',
    async (name, count, terms, graphOpts) => {
      const args = { ...terms, count };
      const failure = failFirstFollowUp();
      const { result, ids, text } = await run(
        args,
        { ...graphOpts, ...failure.opts },
        BOXQ
      );
      const byId = new Map(BOXQ.map((m) => [m.id, m]));
      const expected = ORACLES[name](args).map((m) => m.id);

      expect(failure.injected).toBe(true);
      expect(result.isError).toBeUndefined();
      expect(result._meta.searchMetadata.incomplete).toBe(true);
      expect(text).toContain(
        'A request to Microsoft Graph failed (500 InternalServerError)'
      );
      expect(ids.every((id) => all(args)(byId.get(id)))).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBeLessThanOrEqual(count);
      expect(ids.length).toBeGreaterThanOrEqual(
        Math.min(count, expected.length)
      );
      if (ids.length < count) {
        expect(expected.filter((id) => !ids.includes(id))).toEqual([]);
      }
    }
  );

  test('query + from, count 100: the structured read is held and the from step merged', async () => {
    const args = { query: 'receipt', from: 'bob', count: 100 };
    const failure = failFirstFollowUp();
    const { result, ids, calls } = await run(args, failure.opts, BOXQ);

    expect(failure.injected).toBe(true);
    expect(result._meta.searchMetadata.incomplete).toBe(true);
    // The structured read kept the 4 on its first page (days 1170–1080);
    // the from step's newest and oldest pages add the rest.
    expect(ids.length).toBeGreaterThan(4);
    expect(calls.some((c) => / asc$/.test(c.$orderby || ''))).toBe(true);
  });

  test('query + window: every later request fails too, the kept rows come back alone', async () => {
    let failing = false;
    const { result, ids } = await run(
      { query: 'invoice', receivedBefore: day(1110), count: 100 },
      {
        ...PAGED,
        fail: (_n, _p, endpoint) => {
          if (failing) return graphError(500, 'InternalServerError');
          if (String(endpoint).startsWith('http')) {
            failing = true;
            return graphError(500, 'InternalServerError');
          }
          return null;
        },
      },
      BOXQ
    );

    expect(result.isError).toBeUndefined();
    expect(ids).toEqual(['d1109', 'd1107', 'd1105', 'd1103', 'd1101']);
    expect(result._meta.searchMetadata.incomplete).toBe(true);
  });
});

// Wave P review: a combined read cut short was held even when the next step
// would send the identical request (a date window alone: the date step; one
// `from` or `subject`: its single-term step). In a continuing outage that
// resend failed too, and with no search term the ladder ended in the
// "`receivedAfter` could not be applied" error, losing the rows read. Such a
// read is no longer held: its rows come back with the failure note.
describe('a combined read cut short is not held when the next step repeats it (#413)', () => {
  const err500 = () => graphError(500, 'InternalServerError');
  /** Page 2 of the first read fails; every later request fails outright. */
  const continuingOutage = () => {
    let first = true;
    return {
      failPage: () => {
        if (!first) return null;
        first = false;
        return { page: 1, error: err500() };
      },
      fail: (n) => (n > 0 ? err500() : null),
    };
  };

  test.each([
    ['a date window alone', { receivedAfter: day(2800) }],
    ['one `from`', { from: 'bob', receivedAfter: day(2000) }],
    ['one `subject`', { subject: 'invoice', receivedAfter: day(2000) }],
    ['one `from`, no window', { from: 'bob' }],
  ])(
    '%s, count 100: the 50 rows read and the failure note, after one more request',
    async (_n, args) => {
      const { result, text, calls } = await run(
        { ...args, count: 100 },
        continuingOutage()
      );

      expect(result.isError).toBeUndefined();
      expect(result._meta.returned).toBe(50);
      expect(result._meta.searchMetadata.incomplete).toBe(true);
      expect(text).toContain(
        '> **Partial coverage**: A request to Microsoft Graph failed (500 InternalServerError)'
      );
      expect(text).not.toContain('could not be applied');
      // The failed page once more (#421), then nothing
      expect(calls.map((c) => c.endpoint)).toEqual(['me/messages', 'NEXT']);
    }
  );

  test('control: with two terms the read is still held and the single-term step runs', async () => {
    const { result, calls } = await run(
      { from: 'bob', subject: 'invoice', count: 100 },
      continuingOutage()
    );

    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(1);
  });
});

// #486: Graph sends a next-page link from any exactly full page, and the page
// behind it can be empty. A claim that rests on an unread link says "may".
describe('a full page is not proof of more (#486)', () => {
  test.each([
    ['a listing', { count: 10 }],
    ['from', { from: 'alice', count: 10 }],
    ['subject', { subject: 'note', count: 10 }],
    ['searchExpression', { searchExpression: 'note', count: 10 }],
  ])('%s that holds exactly `count` messages', async (_name, args) => {
    const ten = Array.from({ length: 10 }, (_, i) =>
      msg({ id: `d${i}`, date: day(i), subject: `Note ${i}` })
    );
    const { ids, text, calls } = await run(args, {}, ten);

    expect(ids).toHaveLength(10);
    expect(text).toContain('There may be more emails');
    expect(text).not.toContain('More emails available');
    expect(calls).toHaveLength(1);
  });

  test('a local scan that matched more than `count`: more, and said so', async () => {
    const small = BOX.slice(0, 60);
    const { text, result } = await run(
      { to: 'me@live.com', count: 5 },
      {},
      small
    );

    expect(result._meta.hasMore).toBe(true);
    expect(text).toContain('More emails available. To see them,');
  });

  test('rows narrowed locally from a full page: "may be more beyond them"', async () => {
    // `query` is matched locally in the messages from Bob.
    const { text } = await run({
      from: 'bob@corp.com',
      query: 'nothing',
      count: 50,
    });

    expect(text).toContain('Graph returned, and there may be more beyond them');
    expect(text).not.toContain('more were available');
  });

  test('`$search` read to its limit: the window may lie beyond it', async () => {
    const { text, meta } = await run(
      { query: 'nothing', receivedBefore: day(100), count: 10 },
      PAGED
    );

    expect(meta.searchWindowUnreached).toBe(true);
    expect(text).toContain(
      'so the window may lie beyond what `$search` paging can reach'
    );
  });
});

// The newest and the oldest page of one filter, narrowed locally by another
// (#435 follow-up). Bob's messages, `n` of them, one a day.
describe('both ends of a narrowed search (#435)', () => {
  // The start of any advice to page back by date (#530)
  const PAGE_BACK = '`receivedBefore: "';
  const bobs = (n, hits, more = {}) =>
    Array.from({ length: n }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        from: 'bob@corp.com',
        fromName: 'Bob',
        to: hits.includes(i) ? 'x@empresio.com' : 'me@live.com',
        ...more,
      })
    );
  const ARGS = { from: 'bob@corp.com', to: 'empresio', count: 10 };

  test.each([10, 15, 18])(
    '%i messages: the pages overlap, so all were read and nothing more is claimed',
    async (n) => {
      const { ids, text, meta, result } = await run(
        ARGS,
        {},
        bobs(n, [0, 8, n - 1])
      );

      expect(ids).toEqual([`d${n - 1}`, 'd8', 'd0']);
      expect(meta.finalStrategy).toBe('single-term-from');
      expect(text).not.toContain('Partial coverage');
      expect(text).not.toMatch(/more emails/i);
      expect(meta.partialCoverage).toBeUndefined();
      expect(result._meta.hasMore).toBe(false);
    }
  );

  test('the pages overlap and none match: no "match between them"', async () => {
    const { text } = await run(
      { from: 'bob@corp.com', query: 'zzqq', count: 10 },
      {},
      bobs(15, [])
    );

    expect(text).toContain('No emails found');
    expect(text).not.toContain('applied locally to');
  });

  test('more matches in the overlap than `count`: more, but not unread mail', async () => {
    // Pages of eight: four matches in the newest, five in the oldest.
    const { ids, text } = await run(
      { ...ARGS, count: 8 },
      {},
      bobs(14, [0, 1, 2, 3, 4, 10, 11, 12, 13])
    );

    expect(ids).toHaveLength(8);
    expect(text).toContain('More emails available.');
    expect(text).not.toContain('Partial coverage');
  });

  test('pages that only touch: another message of that moment could be missed', async () => {
    const { text } = await run(ARGS, {}, bobs(19, [0, 18]));

    expect(text).toContain('from 19 messages');
    expect(text).toContain('may exist between the two');
  });

  test('messages received at the same moment prove no overlap, and are counted once', async () => {
    const { text } = await run(
      ARGS,
      {},
      bobs(12, [0, 1], { date: day(5) }).map((m) => ({
        ...m,
        receivedDateTime: day(5),
      }))
    );

    expect(text).toContain('may exist between the two');
    expect(text).not.toContain('from 20 messages');
  });

  test('a gap between the pages: no advice to page back past it', async () => {
    const { ids, text, meta } = await run(ARGS, {}, bobs(60, [0, 5, 30, 55]));

    expect(ids).toEqual(['d55', 'd5', 'd0']);
    expect(text).toContain('from 20 messages matching the server-side filter');
    expect(text).toContain('may exist between the two');
    expect(meta.partialCoverage).toBe(true);
    expect(text).not.toContain(PAGE_BACK);
    expect(text).toContain(
      '_There may be more emails. To see any, raise `count` (up to 50) or narrow the date range with `receivedAfter`/`receivedBefore`._'
    );
  });

  test('the same at count 50', async () => {
    const { ids, text } = await run(
      { ...ARGS, count: 50 },
      {},
      bobs(300, [0, 5, 150, 290])
    );

    expect(ids).toEqual(['d290', 'd5', 'd0']);
    expect(text).not.toContain(PAGE_BACK);
    expect(text).toContain('so narrow the search to see any: add ');
  });

  test('a second page that is not provably the oldest: no such advice either', async () => {
    const { text } = await run(
      ARGS,
      { noAsc: true, unsortedNewest: true },
      bobs(60, [0, 5, 30, 55])
    );

    expect(text).toContain('There may be more emails');
    expect(text).not.toContain(PAGE_BACK);
  });

  test('a subject-only `query` page holding every subject match is still partial', async () => {
    // Mail to empresio is older than the newest 500, so the scan misses it.
    // Eleven subjects say "invoice", so the newest and oldest ten overlap,
    // but d50 says it only in its body, which that step never reads.
    const subjects = [10, 20, 30, 40, 200, 250, 300, 350, 400, 450, 500];
    const box = Array.from({ length: 600 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        subject: subjects.includes(i) ? 'Invoice' : 'Note',
        to: [10, 20, 30, 50].includes(i) ? 'x@empresio.com' : 'me@live.com',
        att: subjects.includes(i) || i === 50,
      })
    );
    box[50].body = 'please see invoice attached';
    const { ids, text, meta, result } = await run(
      { to: 'empresio', query: 'invoice', hasAttachments: true, count: 10 },
      {},
      box
    );

    expect(ids).toEqual(['d30', 'd20', 'd10']);
    expect(meta.finalStrategy).toBe('single-term-query');
    expect(text).toContain('Partial coverage');
    expect(meta.partialCoverage).toBe(true);
    expect(result._meta.hasMore).toBe(true);
  });
});

describe('a complete scan settles what a narrowed page left open (#435)', () => {
  const SEE_BELOW = 'part of the mailbox (see below)';
  const box = Array.from({ length: 300 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: 'Report',
      from: 'bob@corp.com',
      to: i % 2 ? 'x@empresio.com' : 'me@live.com',
    })
  );

  test.each([
    [{ to: 'empresio', from: 'bob@corp.com', query: 'zebra' }],
    [{ from: 'bob@corp.com', query: 'zebra' }],
    [{ subject: 'report', query: 'zebra' }],
  ])('%j: no "would not have been seen"', async (args) => {
    const { text } = await run({ ...args, count: 10 }, {}, box);

    expect(text).toContain('No emails found');
    expect(text).toMatch(/all 300 messages were checked/);
    expect(text).not.toContain('would not have been seen');
    expect(text).not.toContain(SEE_BELOW);
    // The scan did not read bodies, so nothing is claimed absent.
    expect(text).not.toContain(DEFINITIVE);
  });

  test('`query` alone keeps it: `$search` read bodies, the scan did not', async () => {
    // Every body says "zebra" and none is unread; the read stops at 250.
    const bodies = box.map((m) => ({ ...m, body: 'a zebra' }));
    const { text } = await run(
      { query: 'zebra', unreadOnly: true, count: 10 },
      {},
      bodies
    );

    expect(text).toMatch(/all 300 messages were checked/);
    expect(text).toContain('would not have been seen');
  });
});

describe('what a locally narrowed read claims (#486 follow-up)', () => {
  test('everything was read, more than `count` matched: no "more beyond them"', async () => {
    const box = Array.from({ length: 60 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        subject: i % 2 ? 'Invoice' : 'Note',
        from: i % 5 === 0 ? 'bob@corp.com' : 'alice@example.com',
      })
    );
    const { ids, text, meta } = await run(
      { from: 'bob@corp.com', query: 'invoice', count: 3 },
      {},
      box
    );

    expect(ids).toEqual(['d55', 'd45', 'd35']);
    expect(text).toContain('More emails available.');
    expect(text).not.toContain('Partial coverage');
    expect(meta.partialCoverage).toBeUndefined();
  });

  test('an unchecked message past the page is not called a further match', async () => {
    // Bob's newest 60 are to me and fill `count`; the rest are to others.
    const box = Array.from({ length: 100 }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        from: 'bob@corp.com',
        to: i >= 40 ? 'me@live.com' : 'other@corp.com',
      })
    );
    const { ids, text } = await run(
      { from: 'bob@corp.com', to: 'me@live.com', count: 60 },
      {},
      box
    );

    expect(ids).toHaveLength(60);
    expect(text).toContain('There may be more emails.');
    expect(text).not.toContain('More emails available.');
  });
});

describe('a reply says when `query` was not checked against bodies (#492)', () => {
  const TRIED = '`query` was tried as a Graph `$search`';
  const NOT_READ = 'Message bodies were not searched for `query`';
  const box = (n) =>
    Array.from({ length: n }, (_, i) =>
      msg({
        id: `d${i}`,
        date: day(i),
        subject: 'Report',
        from: 'bob@corp.com',
        to: i % 2 ? 'x@empresio.com' : 'me@live.com',
      })
    );
  const FROM = { from: 'bob@corp.com' };
  const refused = failWhen(
    (p) => p.$search,
    graphError(400, 'ErrorInvalidRequest')
  );
  const down = failWhen(
    (p) => p.$search,
    graphError(503, 'ServiceUnavailable')
  );

  describe.each([40, 700])('%i messages', (n) => {
    test.each([
      [FROM],
      [{ to: 'empresio' }],
      [{ subject: 'report' }],
      [{ ...FROM, to: 'empresio' }],
      [{ ...FROM, unreadOnly: true }],
      [{ subject: 'report', receivedAfter: day(5) }],
    ])('`query` with %j: no `$search` sent, none claimed', async (args) => {
      for (const opts of [{}, { lambdaOk: true }]) {
        const { text, calls } = await run(
          { query: 'zebra', count: 10, ...args },
          opts,
          box(n)
        );

        expect(calls.some((c) => c.$search)).toBe(false);
        expect(text).toContain('No emails found');
        expect(text).not.toContain(TRIED);
        expect(text).toContain(NOT_READ);
        expect(text).toContain('use `query` without them');
      }
    });

    test.each([[{}], [{ unreadOnly: true }], [{ receivedAfter: day(5) }]])(
      '`query` with %j: `$search` answered, and is named',
      async (args) => {
        const { text, calls } = await run(
          { query: 'zebra', count: 10, ...args },
          {},
          box(n)
        );

        expect(calls.some((c) => c.$search)).toBe(true);
        expect(
          calls.some((c) => /contains\(subject, 'zebra'/.test(c.$filter))
        ).toBe(true);
        expect(text).toContain(TRIED);
        expect(text).not.toContain(NOT_READ);
      }
    );

    test.each([
      ['refused', refused],
      ['down', down],
    ])('`$search` sent but %s: bodies were not searched', async (_, opts) => {
      const { text, calls } = await run(
        { query: 'zebra', count: 10 },
        opts,
        box(n)
      );

      expect(calls.some((c) => c.$search)).toBe(true);
      expect(text).toContain('No emails found');
      expect(text).not.toContain(TRIED);
      expect(text).toContain(`${NOT_READ}: the Graph \`$search\` failed`);
    });
  });

  // Mail to empresio is older than the newest 500; "invoice" is in three of
  // its subjects and in the body of a fourth. Eight more subjects are to me.
  const subjects = [10, 20, 30, 200, 250, 300, 350, 400, 450, 500, 550];
  const invoices = Array.from({ length: 600 }, (_, i) =>
    msg({
      id: `d${i}`,
      date: day(i),
      subject: subjects.includes(i) ? 'Invoice' : 'Note',
      to: [10, 20, 30, 50].includes(i) ? 'x@empresio.com' : 'me@live.com',
      att: subjects.includes(i) || i === 50,
    })
  );
  const times = (text) => text.split(NOT_READ).length - 1;

  test.each([10, 50])(
    'the subject step found something, count %i: says bodies were not searched, once',
    async (count) => {
      const { ids, text, meta, calls } = await run(
        { to: 'empresio', query: 'invoice', hasAttachments: true, count },
        {},
        invoices
      );

      expect(calls.some((c) => c.$search)).toBe(false);
      expect(ids).toEqual(['d30', 'd20', 'd10']);
      expect(times(text)).toBe(1);
      expect(text).toContain('use `query` without them');
      expect(meta.partialCoverage).toBe(true);
    }
  );

  test('the same when a failed page held its matches back for a later step', async () => {
    // Ten of the eleven subject matches are read before the page fails.
    const { ids, text } = await run(
      { to: 'empresio', query: 'invoice', count: 50 },
      {
        failPage: (_n, p) =>
          /contains\(subject/.test(p.$filter || '')
            ? {
                page: 2,
                size: 5,
                error: graphError(503, 'ServiceUnavailable'),
              }
            : null,
      },
      invoices
    );

    expect(ids).toEqual(['d30', 'd20']);
    expect(text).toContain('Partial coverage**: A request to Microsoft Graph');
    expect(times(text)).toBe(1);
  });

  test('`$search` failed and the subject step answered: says so too', async () => {
    const { ids, text } = await run(
      { query: 'invoice', count: 50 },
      down,
      invoices
    );

    expect(ids).toHaveLength(subjects.length);
    expect(times(text)).toBe(1);
    expect(text).toContain('the Graph `$search` failed');
  });

  test('`$search` answered but the subject step found the match: no such note', async () => {
    // 280 newer body matches fill the read; the one in the window is older.
    const { ids, text, calls } = await run(
      { query: 'invoice', receivedBefore: day(40), count: 50 },
      {},
      invoices.map((m, i) =>
        i >= 300 ? { ...m, body: 'please see invoice attached' } : m
      )
    );

    expect(calls.some((c) => c.$search)).toBe(true);
    expect(ids).toEqual(['d30', 'd20', 'd10']);
    expect(times(text)).toBe(0);
  });
});

// #421: with one step there is no later one to fetch what a failed page left
// unread, so v3.14.3 returned 50 of 100 after a single blip. The failed page
// is asked for once more, by its own link: the pages read aren't read again.
describe('a one-step search asks once more for a page that failed (#421)', () => {
  const err = (status) => graphError(status, `Code${status}`);
  /** Page 2 of the first read fails with `error`; `then` handles the rest. */
  const failPage2 = (error, then = () => null) => ({
    failPage: (n) => (n === 0 ? { page: 1, error } : null),
    fail: (n) => (n > 0 ? then(n) : null),
  });
  const ONE_STEP = [
    ['one `from`', { from: 'bob' }],
    ['one `subject`', { subject: 'invoice' }],
    ['a date window alone', { receivedAfter: day(2000) }],
    ['`unreadOnly` alone', { unreadOnly: true }],
    ['no filter', {}],
    ['a `searchExpression`', { searchExpression: 'invoice' }],
  ];
  const endpoints = (calls) => calls.map((c) => c.endpoint);

  test.each(ONE_STEP)(
    '%s: the full 100, as with no failure',
    async (_n, args) => {
      const control = await run({ ...args, count: 100 });
      expect(control.ids).toHaveLength(100);

      for (const error of [err(500), err(502), err(408)]) {
        const { ids, text, meta, result, calls } = await run(
          { ...args, count: 100 },
          failPage2(error)
        );
        expect(ids).toEqual(control.ids);
        expect(meta.incomplete).toBeUndefined();
        expect(text).toBe(control.text);
        expect(result._meta.hasMore).toBe(control.result._meta.hasMore);
        expect(endpoints(calls)).toEqual(['me/messages', 'NEXT']);
      }
    }
  );

  test('the last page: everything read, so nothing says there is more', async () => {
    const box = BOX.slice(0, 70);
    const control = await run({ count: 100 }, {}, box);
    const { ids, text, result } = await run(
      { count: 100 },
      failPage2(err(500)),
      box
    );

    expect(ids).toHaveLength(70);
    expect(text).toBe(control.text);
    expect(result._meta).toEqual(control.result._meta);
  });

  // The client has already retried these, waits included, or Graph has said
  // no: another request can only add to an outage.
  const dropped = Object.assign(new Error('Network error during API call: x'), {
    code: 'ETIMEDOUT',
  });
  test.each([
    ['503', err(503)],
    ['504', err(504)],
    ['a short 429', Object.assign(err(429), { status: 429, retryAfter: 5 })],
    ['a long 429', Object.assign(err(429), { status: 429, retryAfter: 300 })],
    ['a timeout', dropped],
    ['a 400', err(400)],
    ['a 410', err(410)],
  ])('%s: no more requests, the rows read are kept', async (_n, error) => {
    for (const [, args] of ONE_STEP) {
      const { result, meta, calls } = await run(
        { ...args, count: 100 },
        failPage2(error)
      );
      expect(result._meta.returned).toBe(50);
      expect(meta.incomplete).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });

  test.each([
    ['401', Object.assign(new Error('UNAUTHORIZED'), { status: 401 })],
    ['403', err(403)],
  ])(
    'a %s on the failed page: an error, no more requests',
    async (_n, error) => {
      const { result, calls } = await run(
        { from: 'bob', count: 100 },
        failPage2(error)
      );
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(1);
    }
  );

  test('a 401 on the second try: the sign-in error', async () => {
    const { result, calls } = await run(
      { from: 'bob', count: 100 },
      failPage2(err(500), () =>
        Object.assign(new Error('UNAUTHORIZED'), { status: 401 })
      )
    );
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test('Graph refuses the second try: the rows read are kept', async () => {
    const { result, meta, calls } = await run(
      { from: 'bob', count: 100 },
      failPage2(err(500), () => graphError(400, 'InefficientFilter'))
    );
    expect(result.isError).toBeUndefined();
    expect(result._meta.returned).toBe(50);
    expect(meta.incomplete).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test('a long 429 on the second try: the rows read, with its wait', async () => {
    const { result, text, calls } = await run(
      { from: 'bob', count: 100 },
      failPage2(err(500), () =>
        Object.assign(err(429), { status: 429, retryAfter: 300 })
      )
    );
    expect(result._meta.returned).toBe(50);
    expect(text).toContain('asked to wait 300 seconds');
    expect(calls).toHaveLength(2);
  });

  test('a second try cut short too: both reads’ rows, still partial', async () => {
    // Pages of 20, so page 2 fails first, then the page after it
    const { ids, meta, calls } = await run(
      { from: 'bob', count: 100 },
      {
        failPage: (n) =>
          n < 2 ? { page: 1, size: 20, error: err(500) } : null,
      }
    );
    const control = await run({ from: 'bob', count: 100 });
    expect(ids).toEqual(control.ids.slice(0, 40));
    expect(meta.incomplete).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test('a read that already holds `count` is not continued', async () => {
    const { calls } = await run(
      { from: 'bob', count: 50 },
      failPage2(err(500))
    );
    expect(calls).toHaveLength(1);
  });
});
