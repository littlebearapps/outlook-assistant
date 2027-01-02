/** Short, empty, failed and repeated pages through the real paginator (#558). */
jest.mock('https');

const { EventEmitter } = require('events');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { msg, day } = require('../helpers/fake-graph');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();
const dispatch = createRequestHandler(TOOLS);
const link = 'https://graph.microsoft.com/v1.0/next';
const linked = (value) => ({ value, '@odata.nextLink': link });
const failed = { error: { code: 'PageFailed', message: 'private detail' } };
let requests;
let pages;
let written;
let outputDir;

beforeEach(() => {
  jest.replaceProperty(config, 'USE_TEST_MODE', false);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  requests = [];
  pages = [];
  written = {};
  https.request.mockImplementation((url, { method }, callback) => {
    const { pathname, searchParams } = new URL(url);
    requests.push({ method, pathname, searchParams });
    const req = new EventEmitter();
    req.write = (data) => {
      requests.at(-1).body = JSON.parse(data);
    };
    req.end = () => {
      let body = written;
      if (pathname.endsWith('/$batch')) {
        body = { responses: [{ id: '1', status: 204 }] };
      } else if (method === 'GET') {
        const id = /\/messages\/(\w+)$/.exec(pathname)?.[1];
        body =
          id && id !== 'missing' && id !== 'delta'
            ? msg({ id, att: id.startsWith('file') })
            : pages.shift();
      }
      const res = new EventEmitter();
      res.statusCode = body === failed ? 500 : body?.status || 200;
      res.headers = body?.status === 429 ? { 'retry-after': '120' } : {};
      callback(res);
      res.emit('data', JSON.stringify(body || {}));
      res.emit('end');
    };
    return req;
  });
});
afterEach(() => jest.restoreAllMocks());

const writes = () => requests.filter((r) => r.method !== 'GET');
async function call(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    id: 1,
    params: { name, arguments: args },
  });
  expect(JSON.stringify(result)).not.toContain('private detail');
  return { ...result, text: result.content[0].text };
}

const mail = (n) => msg({ id: `m${n}`, conv: `t${n}`, date: day(300 - n) });
const freshLinks = (...rows) =>
  rows.map((value, i) => ({ value, '@odata.nextLink': `${link}/${i}` }));
const grouped = () => call('search-emails', { groupByConversation: true });
const lookup = () => call('search-emails', { internetMessageId: '<a@b.test>' });
const batch = (format = 'json') =>
  call('export', {
    target: 'messages',
    searchQuery: { maxResults: 3 },
    outputDir,
    format,
  });

describe.each([0, 1])('first page with %i messages', (size) => {
  beforeEach(() => {
    pages = [linked(size ? [mail(1)] : []), { value: [mail(2)] }];
  });

  test('grouping finds the next thread', async () => {
    const result = await grouped();
    expect(result.text).toContain('t2');
    expect(result._meta.conversationCount).toBe(size + 1);
  });

  test('Message-ID finds the next copy', async () => {
    const result = await lookup();
    expect(result.text).toContain('m2');
    expect(result._meta.matchCount).toBe(size + 1);
  });

  test('export saves the next message', async () => {
    const result = await batch();
    expect(result._meta?.successful).toBe(size + 1);
    expect(result._meta.manifest.at(-1).emailId).toBe('m2');
    expect(result.text).not.toContain('maxResults');
  });
});

test('grouping stops at 200 messages and reports partial coverage', async () => {
  pages = [linked([]), linked(Array.from({ length: 201 }, (_, i) => mail(i)))];
  const result = await grouped();
  expect(result._meta).toMatchObject({
    totalMessagesScanned: 200,
    partialCoverage: true,
  });
  expect(requests).toHaveLength(2);
});

test('Message-ID stops at ten and says when more may match', async () => {
  pages = [
    linked([mail(0)]),
    linked(Array.from({ length: 10 }, (_, i) => mail(i + 1))),
  ];
  const result = await lookup();
  expect(result._meta).toMatchObject({ matchCount: 10, hasMore: true });
  expect(result._meta.emailIds).not.toContain('m10');
  expect(result.text).toMatch(/more may match/i);
  expect(requests).toHaveLength(2);
});

test.each([
  ['plain list', {}],
  ['sender', { from: 'alice@example.com' }],
  ['date only', { receivedAfter: day(1) }],
  ['expression', { searchExpression: 'Hello' }],
])('%s reaches a match after ten empty pages', async (_, args) => {
  pages = [...freshLinks(...Array(10).fill([])), { value: [mail(1)] }];
  const result = await call('search-emails', args);
  expect(result.isError).toBeUndefined();
  expect(result.text).toContain('m1');
  expect(requests).toHaveLength(11);
  expect(requests.at(-1).pathname).toBe('/v1.0/next/9');
});

test('a new message resets the count after nine empty pages', async () => {
  const empty = Array(9).fill([]);
  pages = [...freshLinks(...empty, [mail(1)], ...empty), { value: [mail(2)] }];
  const result = await lookup();
  expect(result._meta.emailIds).toEqual(['m1', 'm2']);
  expect(result._meta.partialCoverage).toBeUndefined();
});

test('export saves each message once across overlapping pages', async () => {
  pages = [linked([mail(1), mail(2)]), { value: [mail(2), mail(3)] }];
  const result = await batch();
  expect(result._meta.manifest.map((row) => row.emailId)).toEqual([
    'm1',
    'm2',
    'm3',
  ]);
  expect(result.text).not.toContain('maxResults');
});

test('a repeated Message-ID hit leaves room for a later copy', async () => {
  const first = Array.from({ length: 9 }, (_, i) => mail(i + 1));
  pages = [...freshLinks(first, [mail(9)]), { value: [mail(10)] }];
  const result = await lookup();
  expect(result._meta.matchCount).toBe(10);
  expect(result._meta.emailIds).toEqual([...first.map((m) => m.id), 'm10']);
  expect(result._meta.hasMore).toBeFalsy();
});

test('a structured query stops on repeated rows under fresh links', async () => {
  const rows = [mail(1)];
  pages = freshLinks(...Array(12).fill(rows));
  const result = await call('search-emails', {
    query: 'hello',
    from: 'alice@example.com',
  });
  expect(requests).toHaveLength(11);
  expect(result._meta).toMatchObject({
    returned: 1,
    hasMore: true,
    searchMetadata: { partialCoverage: true, narrowedCandidates: 1 },
  });
});

test('Message-ID keeps earlier matches when new links keep giving empty pages', async () => {
  pages = freshLinks([mail(1)], ...Array(11).fill([]));
  const result = await lookup();
  expect(requests).toHaveLength(11);
  expect(result._meta).toMatchObject({
    emailIds: ['m1'],
    partialCoverage: true,
  });
  expect(result.text).toMatch(/no new/i);
});

test.each([3, 4])('export limit 3 with %i matches', async (count) => {
  const rows = Array.from({ length: count }, (_, i) => mail(i));
  pages = [count === 4 ? linked(rows) : { value: rows }];
  const result = await batch();
  expect(result._meta.successful).toBe(3);
  expect(result.text.includes('searchQuery.maxResults')).toBe(count > 3);
  expect(Boolean(result._meta.nextReceivedBefore)).toBe(count > 3);
  expect(requests[0].searchParams.get('$top')).toBe('4');
  expect(requests).toHaveLength(4);
});

test('grouping keeps the rows before a failed page', async () => {
  pages = [linked([mail(1)]), failed];
  const result = await grouped();
  expect(result._meta).toMatchObject({
    conversationCount: 1,
    partialCoverage: true,
  });
  expect(result.text).toContain('500 PageFailed');
});

describe.each([
  ['Message-ID', lookup],
  ['JSON export', batch],
  ['CSV export', () => batch('csv')],
])('%s', (label, run) => {
  test.each([
    ['failed', failed, /500 PageFailed/],
    ['repeated', linked([]), /repeated/i],
    ['missing', {}, /incomplete/i],
  ])('%s page keeps the earlier matches and warns', async (_, last, reason) => {
    pages = [linked([mail(1)]), last];
    const result = await run();
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/partial|cut short/i);
    expect(result.text).toMatch(reason);
    expect(result.text).toContain('Next step:');
    expect(result._meta.partialCoverage).toBe(true);
    expect(result._meta.searchFailure).toMatch(reason);
    if (label === 'Message-ID') {
      expect(result._meta.emailIds).toEqual(['m1']);
    } else {
      expect(result.text).not.toContain('Batch Export Complete');
      expect(result._meta.successful).toBe(1);
      expect(fs.readdirSync(outputDir)).toHaveLength(1);
    }
  });

  test('no matches before a failure is an error', async () => {
    pages = [linked([]), failed];
    const result = await run();
    expect(result.isError).toBe(true);
    expect(result.text).toContain('500 PageFailed');
    expect(result.text).toContain('Next step:');
    expect(result.text).not.toMatch(/no email/i);
  });
});

test.each(['json', 'csv'])(
  'a cut-short search and failed %s writes share one next step',
  async (format) => {
    pages = [linked([{ id: 'missing' }]), failed, failed];
    const result = await batch(format);
    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({
      partialCoverage: true,
      searchFailure: '500 PageFailed',
      successful: 0,
    });
    expect(result.text).toMatch(/search.*cut short/i);
    expect(result.text.match(/Next step:/g)).toHaveLength(1);
  }
);

const rule = { id: 'r1', displayName: 'Copy', sequence: 1, isEnabled: true };
const category = { id: 'c', displayName: 'Team', color: 'preset0' };

test('a full list stops when new links keep repeating the same rows', async () => {
  const rows = [category];
  pages = freshLinks(...Array(12).fill(rows));
  const result = await call('manage-category', { action: 'list' });
  expect(requests).toHaveLength(11);
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/incomplete|no new/i);
  expect(result.text).toContain('Next step:');
});
const emailAddress = 'a@example.com';
const override = {
  id: 'o',
  senderEmailAddress: { address: emailAddress },
  classifyAs: 'other',
};
const rules = (args) => call('manage-rules', args);
const change = (action) =>
  rules({
    action,
    ruleName: 'Copy',
    ...(action === 'update' && { isEnabled: false }),
    ...(action === 'reorder' && { sequence: 2 }),
  });
const focus = (action) =>
  call('manage-focused-inbox', { action, emailAddress });

test('a missing override list cannot authorise a create', async () => {
  pages = [{ message: 'private detail' }];
  written = override;
  const result = await focus('set');
  expect(writes()).toHaveLength(0);
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/incomplete|missing/i);
  expect(result.text).toContain('Next step:');
});

test('an empty override list allows a create', async () => {
  pages = [{ value: [] }];
  written = override;
  const result = await focus('set');
  expect(result.isError).toBeUndefined();
  expect(writes()).toMatchObject([{ method: 'POST' }]);
});

describe.each([
  ['manage-rules', rule, 'Copy'],
  ['manage-category', category, 'Team'],
  ['manage-focused-inbox', override, emailAddress],
])('%s list', (name, row, expected) => {
  test('a missing value is an error, an empty one is not', async () => {
    pages = [{}];
    const missing = await call(name, { action: 'list' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/incomplete list[^]*Next step: Retry/);
    pages = [{ value: [] }];
    const empty = await call(name, { action: 'list' });
    expect(empty.isError).toBeUndefined();
    expect(empty.text).toMatch(/^No /);
  });

  test('finds an entry on page two', async () => {
    pages = [linked([]), { value: [row] }];
    expect((await call(name, { action: 'list' })).text).toContain(expected);
  });

  test('refuses to present a repeated link as a complete list', async () => {
    pages = [linked([row]), linked([])];
    const result = await call(name, { action: 'list' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/incomplete|repeated/i);
    expect(result.text).toContain('Next step:');
  });
});

test('a repeated rule ID does not make its name ambiguous', async () => {
  pages = [linked([rule]), { value: [rule] }];
  const result = await change('delete');
  expect(result.isError).toBeUndefined();
  expect(writes()).toMatchObject([{ method: 'DELETE' }]);
});

test('a repeated override ID is not another override', async () => {
  pages = [linked([override]), { value: [override] }];
  const result = await focus('delete');
  expect(writes()).toMatchObject([{ method: 'DELETE' }]);
  expect(result.text).not.toMatch(/another override/i);
});

test('categories keep the first row for an ID and all rows without IDs', async () => {
  pages = [
    linked([category, { displayName: 'First' }]),
    {
      value: [{ ...category, displayName: 'Repeat' }, { displayName: 'Last' }],
    },
  ];
  const result = await call('manage-category', { action: 'list' });
  expect(result.text).toContain('Master Categories (3)');
  expect(result.text).toMatch(/Team/);
  expect(result.text).toContain('First');
  expect(result.text).toContain('Last');
  expect(result.text).not.toContain('Repeat');
});

test('duplicate rule names across pages prevent deletion', async () => {
  pages = [linked([rule]), { value: [{ ...rule, id: 'r2' }] }];
  const result = await change('delete');
  expect(result.text).toMatch(/2 rules are named/);
  expect(result.text).toContain('r2');
  expect(writes()).toHaveLength(0);
});

test('rule ID lookup and stored sequence both reach page two', async () => {
  pages = [
    linked([]),
    { value: [rule] },
    linked([]),
    { value: [{ ...rule, sequence: 3 }] },
  ];
  const result = await rules({ action: 'reorder', ruleId: 'r1', sequence: 5 });
  expect(result.text).toContain('to 3 (requested 5');
  expect(writes()).toHaveLength(1);
});

test('a preview checks for a duplicate name on page two', async () => {
  pages = [linked([]), { value: [rule] }];
  const result = await rules({
    action: 'create',
    name: 'Copy',
    sentToMe: true,
    markAsRead: true,
    dryRun: true,
  });
  expect(result.text).toContain('already named');
});

test.each(['set', 'delete'])(
  'override %s uses the ID on page two',
  async (action) => {
    pages = [linked([]), { value: [override] }];
    written = override;
    const result = await focus(action);
    expect(result.isError).toBeUndefined();
    expect(writes()).toMatchObject([
      {
        method: action === 'set' ? 'PATCH' : 'DELETE',
        pathname: '/v1.0/me/inferenceClassification/overrides/o',
      },
    ]);
  }
);

test.each([
  [{}, undefined],
  [{ value: null }, undefined],
  [{ value: [] }, ['Team']],
])('apply-category only warns for a real list (%j)', async (page, missing) => {
  pages = [page];
  const result = await call('apply-category', {
    messageId: 'm1',
    categories: ['Team'],
  });
  expect(result._meta.successful).toBe(1);
  expect(result._meta.notInMasterList).toEqual(missing);
  expect(result.text.includes('master category list')).toBe(Boolean(missing));
});

test.each([
  ['found', { value: [category] }],
  ['missing value', {}],
  ['failed', failed],
  ['repeated', linked([])],
])(
  'apply-category never claims Team is missing when page two is %s',
  async (_, last) => {
    pages = [linked([]), last];
    const result = await call('apply-category', {
      messageId: 'm1',
      categories: ['Team'],
    });
    expect(result._meta?.successful).toBe(1);
    expect(result.text).not.toContain('master category list');
    expect(result._meta.notInMasterList).toBeUndefined();
    expect(pages).toHaveLength(0);
  }
);

const create = {
  action: 'create',
  name: 'New',
  sentToMe: true,
  markAsRead: true,
};

test.each(['create', 'update', 'reorder'])(
  '%s needs the changed rule in the list to confirm its sequence',
  async (action) => {
    written = { id: action === 'create' ? 'new' : rule.id, sequence: 2 };
    pages = [{ value: [rule] }, { value: [] }];
    const result = await rules(
      action === 'create' ? create : { action, ruleName: 'Copy', sequence: 2 }
    );
    expect(writes()).toHaveLength(1);
    expect(result.isError).toBeUndefined();
    expect(result._meta?.confirmed).toBe(false);
    expect(result.text).toMatch(/confirm/i);
    expect(result.text).not.toMatch(
      /No other rule|Renumbered by Exchange|Rule order now/
    );
  }
);

test('a listed rule without a sequence cannot confirm the new order', async () => {
  const other = { ...rule, id: 'r2', displayName: 'Sort', sequence: 2 };
  pages = [
    { value: [rule, other] },
    { value: [{ id: rule.id }, { ...other, sequence: 1 }] },
  ];
  const result = await change('reorder');
  expect(result.isError).toBeUndefined();
  expect(result._meta.confirmed).toBe(false);
  expect(result.text).toContain("couldn't confirm the stored number");
  expect(result.text).not.toMatch(/Renumbered by Exchange|Rule order now/);
});

test.each([401, 403])(
  'a later %i still stops deletion by ID',
  async (status) => {
    pages = [linked([rule]), { status, error: failed.error }];
    const result = await rules({ action: 'delete', ruleId: rule.id });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(status === 401 ? /sign in/i : /403/);
    expect(writes()).toHaveLength(0);
  }
);

describe.each([
  ['failed', failed, /500 PageFailed/],
  ['repeated', linked([]), /repeated/i],
  ['missing list on', {}, /incomplete|missing/i],
  ['invalid list on', { value: 'private detail' }, /incomplete|missing/i],
])('%s second page', (_, last, reason) => {
  test.each([rule.id, 'unseen'])(
    'deletes by ID %s despite the incomplete list',
    async (ruleId) => {
      pages = [linked([rule]), last];
      const result = await rules({ action: 'delete', ruleId });
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain('Successfully deleted');
      expect(writes()).toMatchObject([
        {
          method: 'DELETE',
          pathname: `/v1.0/me/mailFolders/inbox/messageRules/${ruleId}`,
        },
      ]);
    }
  );

  test('automatic sequence ignores the partial list', async () => {
    written = { id: 'new', displayName: 'New', sequence: 2 };
    pages = [linked([{ ...rule, sequence: 150 }]), last, { value: [written] }];
    const result = await rules(create);
    expect(result.isError).toBeUndefined();
    expect(writes()).toMatchObject([
      { method: 'POST', body: { sequence: 100 } },
    ]);
    expect(result.text).toContain('with sequence 2');
  });

  test('a preview gives the same name warning as a failed first page', async () => {
    const preview = { ...create, dryRun: true };
    pages = [failed];
    const unavailable = await rules(preview);
    expect(unavailable.text).toContain(
      "whether another rule already has this name couldn't be checked"
    );
    pages = [linked([rule]), last];
    const result = await rules(preview);
    expect(result.text).toBe(unavailable.text);
    expect(writes()).toHaveLength(0);
  });

  test.each([
    ['rule update', () => change('update')],
    ['rule reorder', () => change('reorder')],
    ['rule deletion', () => change('delete')],
    [
      'rule update by ID',
      () => rules({ action: 'update', ruleId: rule.id, isEnabled: false }),
    ],
    [
      'rule reorder by ID',
      () => rules({ action: 'reorder', ruleId: rule.id, sequence: 2 }),
    ],
    ['override set', () => focus('set')],
    ['override deletion', () => focus('delete')],
  ])('%s makes no change', async (label, run) => {
    pages = [linked([label.startsWith('rule') ? rule : override]), last];
    const result = await run();
    expect(writes()).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(reason);
    expect(result.text).toContain('Next step:');
  });

  test.each(['create', 'update', 'reorder'])(
    'after %s the write stands unconfirmed',
    async (action) => {
      written = rule;
      pages = [{ value: [rule] }, linked([rule]), last];
      const result = await rules(
        action === 'create'
          ? { action, name: 'Copy', sentToMe: true, markAsRead: true }
          : { action, ruleName: 'Copy', sequence: 2 }
      );
      expect(writes()).toHaveLength(1);
      expect(result.isError).toBeUndefined();
      expect(result._meta?.confirmed).toBe(false);
      expect(result.text).toMatch(/confirm/i);
    }
  );
});

const search = (args) => call('search-emails', args);
const empty = { value: [] };
const throttle = { status: 429 };

test.each([
  {},
  { subject: 'Hello' },
  { unreadOnly: true },
  { groupByConversation: true },
  { searchExpression: 'Hello' },
  { to: 'me@live.com' },
])('a repeated link keeps the safe paging advice for %j', async (args) => {
  const rows = (...ids) =>
    linked(ids.map((n) => ({ ...mail(n), isRead: false })));
  pages = [rows(1, 2, 3, 4), rows(5, 6, 7, 8)];
  const { _meta: meta, text } = await search({ ...args, count: 12 });
  expect(meta.returned ?? meta.conversationCount).toBe(8);
  expect((meta.searchMetadata || meta).partialCoverage).toBe(true);
  expect(meta.hasMore).toBe(true);
  if (args.searchExpression || args.to) {
    expect(meta.nextReceivedBefore).toBeUndefined();
  } else {
    expect(Date.parse(meta.nextReceivedBefore)).toBe(Date.parse(day(292)));
    expect(text).toContain(meta.nextReceivedBefore);
  }
});

test.each([
  ['a repeated link', { ...linked([]) }],
  ['a long wait', throttle],
])('a local scan ended by %s says there is more', async (_, last) => {
  pages = [linked([mail(1), mail(2)]), last];
  const { _meta: meta } = await search({
    to: 'me@live.com',
    searchAllFolders: true,
    count: 50,
  });
  expect(meta.returned).toBe(2);
  expect(meta.searchMetadata.partialCoverage).toBe(true);
  expect(meta.hasMore).toBe(true);
});

test.each([
  ['list-events', {}],
  ['manage-contact', { action: 'list' }],
  ['manage-contact', { action: 'search', query: 'a' }],
  ['search-people', { query: 'a' }],
  ['search-emails', { deltaMode: true }],
])('test mode answers %s %j with an empty list', async (name, args) => {
  jest.replaceProperty(config, 'USE_TEST_MODE', true);
  const result = await call(name, args);
  expect(result.isError).toBeFalsy();
  expect(requests).toEqual([]);
});

test('test mode takes back the delta token it gave', async () => {
  jest.replaceProperty(config, 'USE_TEST_MODE', true);
  const first = await call('search-emails', { deltaMode: true });
  const token = /https:\S+deltatoken=simulated/.exec(first.text)[0];
  const next = await call('search-emails', {
    deltaMode: true,
    deltaToken: token,
  });
  expect(next.isError).toBeFalsy();
  expect(next.text).toContain(token);
});

test('a query stopped by a long wait does not claim a subject search', async () => {
  pages = [linked([{ ...mail(1), isRead: true }]), throttle];
  const { text } = await search({ query: 'invoice', unreadOnly: true });
  expect(requests).toHaveLength(2);
  expect(text).toContain('120 seconds');
  expect(text).not.toContain('as text in the subject');
});

describe('Graph list replies', () => {
  require('../helpers/shared-mailbox').enableSharedMailbox('read');

  describe.each([
    ['search-emails', { unreadOnly: true }],
    ['search-emails', { receivedBefore: day(300) }],
    ['search-emails', { deltaMode: true }],
    ['access-shared-mailbox', { sharedMailbox: 'team@example.com' }],
    ['list-events', {}],
    ['manage-contact', { action: 'list' }],
    ['manage-contact', { action: 'search', query: 'Alice' }],
    ['search-people', { query: 'Alice' }],
  ])('%s %j', (tool, args) => {
    function replies(page) {
      if (args.deltaMode || args.sharedMailbox) {
        return [{ id: 'inbox', displayName: 'Inbox' }, page];
      }
      // Date-only searches can retry. Contact searches can scan after a miss.
      return [page, args.receivedBefore ? page : empty];
    }

    test.each([{}, { value: 'private detail' }])(
      'an incomplete list is an error (%j)',
      async (page) => {
        pages = replies(page);
        const result = await call(tool, args);
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/incomplete list[^]*Next step: Retry/);
        expect(result.text).not.toContain('no response');
      }
    );

    test('a real empty list succeeds', async () => {
      pages = replies(empty);
      const result = await call(tool, args);
      expect(result.isError).toBeUndefined();
      expect(result.text).not.toMatch(/incomplete list/i);
    });
  });

  test('a missing second page keeps the events already read', async () => {
    pages = [linked([{ id: 'event1', subject: 'Planning' }]), {}];
    const result = await call('list-events', {});
    expect(result.isError).toBeUndefined();
    expect(result._meta).toMatchObject({ returned: 1, incomplete: true });
    expect(result.text).toContain('Planning');
    expect(result.text).toMatch(/incomplete list.*Repeat the call/i);
  });
});

test('a failed export distinguishes IDs with surrounding spaces', async () => {
  pages = [failed];
  const result = await call('export', {
    target: 'messages',
    emailIds: ['m1', ' m1 '],
    outputDir,
    format: 'json',
  });
  expect(result._meta.manifest[0].emailId).toBe('m1');
  expect(result._meta.failures).toMatchObject([{ emailId: ' m1 ' }]);
  expect(result.text).toContain('ID `" m1 "`');
});

test.each(['json', 'csv'])(
  '%s counts messages without usable IDs without requesting them',
  async (format) => {
    pages = [
      linked([mail(1)]),
      { value: [{ id: '' }, { id: '  ' }, {}, { id: 42 }] },
    ];
    const result = await call('export', {
      target: 'messages',
      searchQuery: { subject: 'invoice' },
      includeAttachments: true,
      format,
      outputDir,
    });
    expect(requests.map((r) => r.pathname).slice(2)).toEqual([
      '/v1.0/me/messages/m1',
    ]);
    expect(result._meta).toMatchObject({ total: 5, successful: 1, failed: 4 });
    expect(result._meta.failures).toHaveLength(4);
    expect(result.text).toMatch(/message 2.*ID/i);
    expect(result.text).not.toContain('Batch Export Complete');
  }
);

test.each([401, 429])(
  'after a %i search failure the export keeps earlier matches until its own refusal',
  async (status) => {
    pages = [
      linked([mail(1), { id: 'missing' }, mail(3)]),
      { status },
      { status },
    ];
    const result = await call('export', {
      target: 'messages',
      searchQuery: { subject: 'invoice' },
      outputDir,
      format: 'json',
    });
    expect(result._meta).toMatchObject({
      successful: 1,
      failed: 1,
      notTried: ['m3'],
      partialCoverage: true,
    });
    expect(result.text).toMatch(/m3.*not tried/);
  }
);

describe.each([
  ['missing', {}],
  ['repeated', linked([])],
])('%s page', (_, last) => {
  test.each([
    {},
    { subject: 'invoice' },
    { groupByConversation: true, subject: 'invoice' },
    { internetMessageId: 'x' },
    { conversationId: 'c' },
  ])('never proves absence for %j', async (args) => {
    pages = [linked([]), last, empty, empty];
    const result = await search(args);
    expect(result.text).not.toMatch(
      /every message there was checked|No Email Found|^No emails found|^No messages found/i
    );
    expect(result.text).toMatch(/partial|incomplete|repeated|truncated/i);
  });
  test.each([{}, { subject: 'invoice' }, { conversationId: 'c' }])(
    'keeps earlier mail for %j',
    async (args) => {
      pages = [linked([mail(1)]), last];
      const result = await search(args);
      if (args.conversationId) expect(result._meta.messageCount).toBe(1);
      else expect(result.text).toContain('m1');
      expect(result.text).toMatch(/partial|incomplete|truncated/i);
      expect(
        result._meta.partialCoverage ||
          result._meta.searchMetadata?.partialCoverage ||
          result._meta.truncated
      ).toBe(true);
    }
  );
});

const overlap = () => {
  const rows = (...ids) =>
    ids.map((n) => ({ ...mail(n), conversationId: 'c' }));
  return [linked(rows(1, 2)), { value: rows(2, 3) }];
};
test.each([
  {},
  { subject: 'invoice' },
  { conversationId: 'c' },
  { groupByConversation: true },
])('overlap counts once before the limit for %j', async (args) => {
  pages = overlap();
  const result = await search({ ...args, count: 3 });
  const meta = result._meta;
  expect(meta.returned ?? meta.messageCount ?? meta.totalMessagesScanned).toBe(
    3
  );
  expect(result.text.match(/\bm2\b/g)?.length || 0).toBeLessThanOrEqual(1);
  if (!args.groupByConversation && !args.conversationId) {
    expect(result.text).toContain('m3');
  }
});
test('overlap is downloaded and archived once', async () => {
  pages = [...overlap(), mail(1), mail(2), mail(3), mail(4)];
  const result = await call('export', {
    target: 'conversation',
    conversationId: 'c',
    format: 'mbox',
    outputDir,
  });
  expect(requests.slice(2).map((r) => r.pathname)).toEqual(
    ['m1', 'm2', 'm3'].map((id) => `/v1.0/me/messages/${id}/$value`).reverse()
  );
  expect(
    fs.readFileSync(result._meta.files[0], 'utf8').match(/^From /gm)
  ).toHaveLength(3);
});

test.each([{}, { subject: 'invoice' }, { conversationId: 'c' }])(
  'keeps both rows without IDs in %j',
  async (args) => {
    pages = [linked([{ subject: 'first' }]), { value: [{ subject: 'last' }] }];
    const result = await search(args);
    expect(result._meta.returned ?? result._meta.messageCount).toBe(2);
  }
);

const bodyArgs = { query: 'invoice', unreadOnly: true };
const hits = {
  value: [1, 2].map((n) => ({ ...mail(n), isRead: false, subject: 'invoice' })),
};
test.each([
  ['stalled', linked([])],
  ['failed', failed],
])(
  'a %s body read with no dates cannot borrow the subject date',
  async (_, last) => {
    pages = [linked([]), last, hits];
    const result = await search(bodyArgs);
    expect(result._meta.returned).toBe(2);
    expect(result._meta.totalAvailable).toBeFalsy();
    expect(result._meta.hasMore).toBe(true);
    expect(result._meta.nextReceivedBefore).toBeUndefined();
    expect(result.text).not.toMatch(/2\/2|receivedBefore: /);
    expect(result.text).toMatch(/may (?:be|have)|may exist/i);
  }
);
test('a capped body read gives only its own safe date alongside older subject matches', async () => {
  pages = [
    ...freshLinks(
      ...Array.from({ length: 5 }, (_, i) =>
        Array.from({ length: 50 }, (row, j) => mail(i * 50 + j + 1))
      )
    ),
    { value: [{ ...mail(300), isRead: false, subject: 'invoice' }] },
  ];
  const result = await search(bodyArgs);
  expect(result._meta.returned).toBe(1);
  expect(result._meta.hasMore).toBe(true);
  expect(result._meta.totalAvailable).toBeFalsy();
  expect(result.text).not.toContain('1/1');
  expect(Date.parse(result._meta.nextReceivedBefore)).toBe(
    Date.parse(mail(250).receivedDateTime)
  );
  expect(result.text).toMatch(/may be more|more emails may/i);
});

const all = { query: 'invoice', searchAllFolders: true };
test('Junk and Deleted Items share a count after merging duplicate IDs', async () => {
  pages = [
    empty,
    empty,
    { value: [mail(1), mail(2)] },
    { value: [mail(1), mail(3)] },
    empty,
  ];
  const result = await search({ ...all, count: 2 });
  expect(result.text.match(/\bm1\b/g)).toHaveLength(1);
  expect(result.text).toContain('m2');
  expect(result._meta.searchMetadata.foundIn).toEqual({ 'Junk Email': 2 });
});

test('a lone @ never matches a missing sender', async () => {
  pages = [
    empty,
    empty,
    { value: [{ ...mail(1), from: null, subject: 'invoice' }] },
  ];
  const result = await search({ from: ' @ ', subject: 'invoice' });
  expect(result._meta.returned).toBe(0);
  expect(requests[0].searchParams.get('$filter')).toContain("'@'");
});
test('export treats a lone @ literally', async () => {
  pages = [empty];
  await call('export', {
    target: 'messages',
    searchQuery: { from: ' @ ' },
    outputDir,
  });
  expect(requests[0].searchParams.get('$filter')).toContain("'@'");
});

test.each([
  ['subject', [empty, throttle]],
  ['Junk Email', [empty, { value: [mail(1)] }, throttle]],
])('long wait in %s stops all later searches', async (_, responses) => {
  pages = [...responses, empty, empty, empty];
  const result = await search(all);
  expect(requests).toHaveLength(responses.length);
  expect(result.text).toContain('120 seconds');
  expect(result.text).toContain('Deleted Items');
  expect(result.text).toContain('Junk Email');
  expect(result.text).not.toContain('All folders were searched');
  if (responses.length === 3) expect(result.text).toContain('m1');
});
test.each(['unreadOnly', 'hasAttachments'])(
  'later %s page gives the wait',
  async (field) => {
    pages = [linked([]), throttle];
    const result = await search({ [field]: true });
    expect(result.text).toContain('120 seconds');
    expect(requests).toHaveLength(2);
  }
);
test.each(['searchExpression', 'kqlQuery'])(
  'blank %s uses list defaults',
  async (field) => {
    pages = [empty];
    const result = await search({ [field]: '   ' });
    expect(requests[0].searchParams.get('$top')).toBe('25');
    expect(result._meta?.searchMetadata).toBeUndefined();
  }
);

test('grouping trusts a received date Graph filtered at higher precision', async () => {
  pages = [
    { value: [{ ...mail(1), receivedDateTime: '2026-03-01T22:30:00Z' }] },
  ];
  const result = await search({
    groupByConversation: true,
    receivedAfter: '2026-03-01T22:30:00.500Z',
  });
  expect(requests[0].searchParams.get('$filter')).toContain(
    '2026-03-01T22:30:00.500Z'
  );
  expect(result._meta.messagesMatched).toBe(1);
});
test.each(['T', ' '])(
  'refuse impossible offsets after "%s" before preview',
  async (sep) => {
    const result = await call('create-event', {
      subject: 'test',
      start: `2026-03-02${sep}09:00+99:00`,
      end: '2026-03-02T10:00',
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Next step:');
    expect(requests).toHaveLength(0);
  }
);

test('a later search throttle still lets the export save all known messages', async () => {
  pages = [
    linked(Array.from({ length: 12 }, (_, i) => ({ id: `file${i}` }))),
    throttle,
    ...Array(12).fill(empty),
  ];
  const result = await call('export', {
    target: 'messages',
    searchQuery: { subject: 'invoice' },
    includeAttachments: true,
    format: 'json',
    outputDir,
  });
  expect(result._meta).toMatchObject({ partialCoverage: true, successful: 12 });
  expect(requests).toHaveLength(26);
  expect(result.text).toContain('120 seconds');
});

test('a missing ID is a failed message even as the only match', async () => {
  pages = [{ value: [{}] }];
  const result = await batch();
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/Message 1.*ID/);
  expect(result._meta.failed).toBe(1);
  expect(requests).toHaveLength(1);
});

test('a failed first body request cannot borrow the subject total', async () => {
  pages = [failed, hits];
  const result = await search(bodyArgs);
  expect(result._meta.returned).toBe(2);
  expect(result._meta.hasMore).toBe(true);
  expect(result._meta.totalAvailable).toBeFalsy();
  expect(result._meta.nextReceivedBefore).toBeUndefined();
});

test('a long wait on a later body page keeps earlier hits and stops fallback', async () => {
  pages = [linked([mail(1)]), throttle, empty, empty];
  const result = await search(all);
  expect(requests).toHaveLength(2);
  expect(result.text).toContain('m1');
  expect(result.text).toContain('120 seconds');
  expect(result._meta.hasMore).toBe(true);
});

test('a long wait on a later plain list page keeps earlier emails', async () => {
  pages = [linked([mail(1), mail(2)]), throttle];
  const result = await search({});
  expect(result.text).toContain('m1');
  expect(result.text).toContain('120 seconds');
  expect(result._meta.partialCoverage).toBe(true);
  expect(result._meta.hasMore).toBe(true);
  expect(Date.parse(result._meta.nextReceivedBefore)).toBe(
    Date.parse(day(298))
  );
});

test('overlap after retrying a failed page does not fill the count', async () => {
  pages = [linked([mail(1)]), failed, { value: [mail(1), mail(2)] }];
  const result = await search({ unreadOnly: true, count: 2 });
  expect(result.text).toContain('m2');
  expect(result._meta.returned).toBe(2);
});

test('a repeated fresh page cannot keep an ordinary list running indefinitely', async () => {
  pages = freshLinks(...Array(102).fill([mail(1)]));
  const result = await search({});
  expect(result._meta).toMatchObject({ returned: 1, partialCoverage: true });
  expect(requests.length).toBeGreaterThan(11);
  expect(pages.length).toBeGreaterThan(0);
});

test('a missing ID at the limit gives no date or advice to use a missing ID', async () => {
  pages = [{ value: [mail(1), {}, mail(3), mail(4)] }];
  const result = await batch();
  expect(result._meta).toMatchObject({ failed: 1, successful: 2 });
  expect(result._meta.nextReceivedBefore).toBeUndefined();
  expect(result.text).not.toContain('their IDs are in');
});

test('a refused body request cannot borrow a total from another step', async () => {
  pages = [{ status: 400, error: { code: 'SearchWithFilter' } }, hits];
  const result = await search(bodyArgs);
  expect(result._meta.returned).toBe(2);
  expect(result._meta.hasMore).toBe(true);
  expect(result._meta.totalAvailable).toBeNull();
  expect(result._meta.nextReceivedBefore).toBeUndefined();
});
