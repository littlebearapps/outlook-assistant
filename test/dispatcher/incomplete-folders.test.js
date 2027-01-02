/** Missing folder counts, folder pages and move answers (#586). */
jest.mock('https');

const { EventEmitter } = require('events');
const https = require('https');
const config = require('../../config');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { wellKnownFolder } = require('../helpers/well-known-folders');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();
const dispatch = createRequestHandler(TOOLS);
const team = 'team@example.com';
const folder = (id, children = 0, items = 0) => ({
  id,
  displayName: id,
  childFolderCount: children,
  totalItemCount: items,
});
let replies;
let requests;

beforeEach(() => {
  jest.replaceProperty(config, 'USE_TEST_MODE', false);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  requests = [];
  replies = {};
  https.request.mockImplementation((url, { method }, callback) => {
    const { pathname, searchParams } = new URL(url);
    const [parent, last] = decodeURIComponent(pathname).split('/').slice(-2);
    const key = last === 'childFolders' ? `${parent}/children` : last;
    requests.push({ method, key, searchParams });
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      const body = Array.isArray(replies[key])
        ? replies[key].shift()
        : (replies[key] ?? wellKnownFolder(method, pathname) ?? {});
      if (body === 'lost') return req.emit('error', new Error('lost'));
      const res = new EventEmitter();
      res.statusCode = body.status || 200;
      res.headers = body.status === 429 ? { 'retry-after': '120' } : {};
      callback(res);
      res.emit('data', JSON.stringify(body));
      res.emit('end');
    };
    return req;
  });
});
afterEach(() => jest.restoreAllMocks());

const call = (name, args) =>
  dispatch({ method: 'tools/call', params: { name, arguments: args } });
const folders = (args) => call('folders', args);
const preview = () =>
  folders({ action: 'delete', folderId: 'A', dryRun: true });
const keys = () => requests.map((r) => r.key);

describe('delete preview', () => {
  test('counts hidden folders and their contents at every level', async () => {
    replies = {
      A: folder('A', 2),
      'A/children': { value: [folder('B', 1, 4), folder('C', 0, 3)] },
      'B/children': { value: [{ ...folder('D', 0, 5), isHidden: true }] },
    };
    const result = await preview();
    expect(result.content[0].text).toContain(
      '3 subfolders (1 hidden) holding 12 more items'
    );
    expect(result._meta).toMatchObject({
      partial: false,
      subfolders: 3,
      hiddenSubfolders: 1,
      subfolderItems: 12,
    });
    for (const { key, method, searchParams } of requests) {
      expect(method).toBe('GET');
      if (key.endsWith('/children')) {
        expect(searchParams.get('includeHiddenFolders')).toBe('true');
        expect(searchParams.get('$select').split(',')).toContain('isHidden');
      }
    }
  });

  test.each([false, true])(
    'fewer children than counted (nested %s)',
    async (nested) => {
      replies.A = folder('A', 1);
      replies['A/children'] = { value: nested ? [folder('B', 1)] : [] };
      replies['B/children'] = { value: [] };
      const result = await preview();
      expect(result.content[0].text).not.toMatch(/empty/);
      expect(result.content[0].text).toMatch(
        /Graph counts subfolders.*list.*more/
      );
      expect(result._meta.partial).toBe(true);
      expect(result._meta).not.toHaveProperty('hiddenSubfolders');
    }
  );

  test('more children than counted are all included', async () => {
    replies.A = folder('A', 1);
    replies['A/children'] = { value: [folder('B'), folder('C')] };
    const result = await preview();
    expect(result._meta).toMatchObject({ partial: false, subfolders: 2 });
    expect(result._meta).not.toHaveProperty('hiddenSubfolders');
  });

  test.each([
    ['A', 'totalItemCount', undefined],
    ['A', 'childFolderCount', '0'],
    ['B', 'totalItemCount', '4'],
    ['B', 'childFolderCount', null],
  ])('%s has no numeric %s', async (id, field, value) => {
    replies.A = folder('A', id === 'B' ? 1 : 0);
    const child = folder('B');
    (id === 'A' ? replies.A : child)[field] = value;
    replies['A/children'] = { value: id === 'B' ? [child] : [] };
    replies['B/children'] = { value: [] };
    const result = await preview();
    expect(result.content[0].text).not.toMatch(/empty/);
    expect(result._meta.partial).toBe(true);
    expect(result.content[0].text).toMatch(/unknown|missing|didn't give/i);
    if (field === 'childFolderCount') {
      expect(keys()).toContain(`${id}/children`);
    } else {
      expect(
        id === 'A' ? result._meta.items : result._meta.subfolderItems
      ).toBeNull();
    }
  });
});

describe('folder pages', () => {
  const next = 'https://graph.microsoft.com/v1.0/next';
  beforeEach(() => {
    replies = {
      mailFolders: { value: [folder('A', 1), folder('B', 1)] },
      'A/children': { value: [folder('X')] },
      'B/children': {},
    };
  });

  test.each([false, true])(
    'delete stops at the unread branch (later page %s)',
    async (later) => {
      if (later) {
        replies['B/children'] = { value: [], '@odata.nextLink': next };
        replies.next = { value: {}, '@odata.nextLink': `${next}/another` };
      }
      const result = await folders({ action: 'delete', folderName: 'X' });
      expect(keys()).toEqual([
        'mailFolders',
        'A/children',
        'B/children',
        ...(later ? ['next'] : []),
      ]);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/folder list/i);
      expect(result.content[0].text).toContain('folderId');
      expect(result.content[0].text).toContain('Nothing was deleted');
      expect(result.content[0].text).toMatch(/Wait a minute.*repeat the call/);
    }
  );

  const list = (name) =>
    call(
      name,
      name === 'folders'
        ? { action: 'list' }
        : { sharedMailbox: team, listFolders: true }
    );

  test.each(['folders', 'access-shared-mailbox'])(
    '%s keeps other branches and advises retrying the listing',
    async (name) => {
      const result = await list(name);
      expect(result._meta).toMatchObject({ partial: true, folderCount: 3 });
      expect(result.content[0].text).toContain('X');
      expect(result.content[0].text).toMatch(/subfolders of "B".*folder list/);
      expect(result.content[0].text).toMatch(/retry the folder listing/i);
      expect(result.content[0].text).not.toContain("folder's ID");
    }
  );

  test.each(['folders', 'access-shared-mailbox'])(
    '%s stops before checking shortcuts on a broken top-level list',
    async (name) => {
      replies.mailFolders = {
        value: [folder('Sent')],
        '@odata.nextLink': next,
      };
      replies.next = {};
      const result = await list(name);
      expect(keys()).toEqual(['mailFolders', 'next']);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/retry the folder listing/i);
    }
  );

  test.each([undefined, null, '0'])(
    'a child count of %j can hide a second match',
    async (count) => {
      replies.mailFolders.value[1].childFolderCount = count;
      replies['B/children'] = { value: [{ ...folder('Y'), displayName: 'X' }] };
      const result = await folders({ action: 'delete', folderName: 'X' });
      expect(keys()).toEqual(['mailFolders', 'A/children', 'B/children']);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('B/X');
    }
  );

  test.each([undefined, null, '0'])(
    'both listings follow children with a count of %j',
    async (count) => {
      replies.mailFolders.value[1].childFolderCount = count;
      replies['B/children'] = { value: [folder('Y')] };
      for (const name of ['folders', 'access-shared-mailbox']) {
        const shown = await list(name);
        expect(shown._meta).toMatchObject({ partial: false, folderCount: 4 });
      }
    }
  );

  test.each([
    ['create', 'created', false],
    ['delete', 'deleted', false],
    ['create', 'created', true],
    ['delete', 'deleted', true],
  ])(
    'a broken list during %s says nothing was %s (repeated link %s)',
    async (action, verb, repeated) => {
      const page = repeated ? { value: [], '@odata.nextLink': next } : {};
      replies.mailFolders = page;
      replies.A = folder('A', 1);
      replies['A/children'] = page;
      replies.next = page;
      const result =
        action === 'create'
          ? await folders({ action, name: 'New' })
          : await preview();
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain(`Nothing was ${verb}`);
      expect(text).toMatch(/Next step: Wait a minute.*repeat the call/i);
      expect(text).not.toMatch(/retry the folder listing/i);
      expect(requests.every((r) => r.method === 'GET')).toBe(true);
    }
  );

  test('a missing list while finding a parent also offers its ID', async () => {
    const result = await folders({
      action: 'create',
      name: 'New',
      parentFolder: 'X',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('parentFolderId');
    expect(result.content[0].text).toContain('Nothing was created');
    expect(result.content[0].text).toMatch(/Wait a minute.*repeat the call/);
    expect(requests.every((r) => r.method === 'GET')).toBe(true);
  });

  test('a bad top page stops the shortcut check', async () => {
    replies.mailFolders = {};
    const result = await folders({
      action: 'move',
      emailIds: 'm',
      targetFolder: 'sent',
    });
    expect(keys()).toEqual(['sentitems', 'mailFolders']);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('targetFolderId');
  });

  test('a bad page stops the check for two paths that look alike', async () => {
    replies.mailFolders.value.push({ ...folder('twin', 1), displayName: 'A ' });
    replies['twin/children'] = {};
    const result = await folders({ action: 'delete', folderName: 'A/X' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/folder list/i);
    expect(keys()).toEqual(['mailFolders', 'A/children', 'twin/children']);
  });

  test('a shorter visible list is fine for a lookup and a real delete', async () => {
    replies['B/children'] = { value: [] };
    expect((await folders({ action: 'list' }))._meta.partial).toBe(false);
    const result = await folders({ action: 'delete', folderName: 'X' });
    expect(result.isError).toBeUndefined();
    expect(requests.at(-1)).toMatchObject({ method: 'DELETE', key: 'X' });
    for (const { searchParams } of requests) {
      expect(searchParams.has('includeHiddenFolders')).toBe(false);
    }
  });
});

describe('unanswered requests', () => {
  const move = (emailIds) =>
    folders({ action: 'move', emailIds, targetFolderId: 'A' });
  beforeEach(() => {
    replies.A = folder('A');
    replies.$batch = {
      responses: [{ id: '0', status: 200, body: { id: 'new' } }],
    };
  });

  test.each(['flag', 'unflag', 'complete', 'set'])(
    '%s keeps the check for repeatable writes',
    async (action) => {
      const ids = ['m1', 'm2'];
      if (action === 'complete') {
        const responses = ids.map((_, i) => ({
          id: String(i),
          status: 200,
          body: { flag: { flagStatus: 'flagged' } },
        }));
        replies.$batch = [{ responses }, replies.$batch];
      }
      const result =
        action === 'set'
          ? await call('apply-category', {
              action,
              messageIds: ids,
              categories: ['X'],
            })
          : await call('update-email', { action, ids });
      expect(result._meta.errors[0].unconfirmed).toBe(true);
      expect(result.content[0].text).toContain(
        'Check whether the change was made'
      );
    }
  );

  test('a missing category read just needs a repeat', async () => {
    replies.$batch = { responses: [] };
    const result = await call('apply-category', {
      action: 'add',
      messageIds: ['m1', 'm2'],
      categories: ['X'],
    });
    expect(result.content[0].text).toContain(
      'Next step: Repeat the call for it.'
    );
    expect(result._meta.errors[0]).not.toHaveProperty('unconfirmed');
  });

  test('the second move has no result in the batch', async () => {
    const result = await move('m1,m2');
    expect(result._meta.failed).toMatchObject([
      {
        id: 'm2',
        error: expect.stringContaining('no result'),
        unconfirmed: true,
      },
    ]);
    expect(result.content[0].text).toMatch(/Email 2 .*no result/);
    expect(result.content[0].text).toMatch(
      /Next step: .*ID.*look in the target folder/
    );
    expect(result.content[0].text).not.toContain(
      'Check whether the change was made'
    );
  });

  test.each(['lost', { status: 500 }])(
    'one move with answer %j',
    async (reply) => {
      replies.move = reply;
      const result = await move('m1');
      expect(keys()).toEqual(['A', 'move']);
      expect(result._meta.failed[0].unconfirmed).toBe(true);
      expect(result.content[0].text).toMatch(
        /Next step: .*ID.*look in the target folder/
      );
    }
  );
});

test.each([
  ['A', 0],
  ['A', 1],
  ['B', 1],
])(
  'preview treats %s with 2 unread out of %i as unknown',
  async (id, total) => {
    replies.A = folder('A', id === 'B' ? 1 : 0);
    const child = folder('B');
    Object.assign(id === 'A' ? replies.A : child, {
      totalItemCount: total,
      unreadItemCount: 2,
    });
    replies['A/children'] = { value: [child] };
    const result = await preview();
    expect(result.content[0].text).not.toMatch(/empty|2 unread/);
    expect(result.content[0].text).toMatch(/unknown/);
    expect(result._meta.partial).toBe(true);
    expect(
      id === 'A' ? result._meta.items : result._meta.subfolderItems
    ).toBeNull();
  }
);

test.each([false, true])(
  'move accepted without an ID, immutable=%s',
  async (immutable) => {
    jest.replaceProperty(config, 'USE_IMMUTABLE_IDS', immutable);
    replies.A = folder('A');
    replies.move = { status: 201 };
    const result = await folders({
      action: 'move',
      emailIds: 'M',
      targetFolderId: 'A',
    });
    expect(result.isError).toBeUndefined();
    expect(result._meta).toEqual({
      moved: [{ oldId: 'M', newId: immutable ? 'M' : null }],
      failed: [],
    });
    const text = result.content[0].text;
    expect(text).toContain('Successfully moved 1');
    if (immutable) expect(text).toContain('M -> M');
    else {
      expect(text).not.toMatch(/M ->|null/);
      expect(text).toMatch(/new ID.*unknown.*search-emails.*target folder/i);
    }
  }
);

test('a large batch names the accepted move with no usable ID', async () => {
  jest.replaceProperty(config, 'USE_IMMUTABLE_IDS', false);
  replies.A = folder('A');
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  replies.$batch = {
    responses: ids.map((id, i) => ({
      id: String(i),
      status: 201,
      body: { id: i === 4 ? ' ' : `${id}2` },
    })),
  };
  const result = await folders({
    action: 'move',
    emailIds: ids.join(','),
    targetFolderId: 'A',
  });
  expect(result._meta.moved[4]).toEqual({ oldId: 'e', newId: null });
  expect(result._meta.moved[5]).toEqual({ oldId: 'f', newId: 'f2' });
  expect(result.content[0].text).toMatch(
    /new ID.*unknown.*`e`.*search-emails/i
  );
});

test('a malformed message ID stops the move before the folder lookup', async () => {
  replies.A = folder('A');
  const result = await folders({
    action: 'move',
    emailIds: 'M,\udc00',
    targetFolderId: 'A',
  });
  expect(keys()).toEqual([]);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/emailIds.*Unicode/);
});

test('a long wait stops the walk and names every unchecked branch', async () => {
  replies.mailFolders = { value: ['A', 'B', 'C'].map((id) => folder(id, 1)) };
  replies['A/children'] = { status: 429 };
  const result = await call('access-shared-mailbox', {
    sharedMailbox: team,
    listFolders: true,
  });
  expect(keys()).toEqual(['mailFolders', 'A/children']);
  expect(result.content[0].text).toContain('120 seconds');
  for (const id of ['B', 'C']) {
    expect(result.content[0].text).toContain(`subfolders of "${id}"`);
  }
});

test.each(['standard', 'minimal'])(
  'shared delta paging at %s keeps the mailbox',
  async (outputVerbosity) => {
    const link = `https://graph.microsoft.com/v1.0/users/${team}/mailFolders/F/messages/delta?$skiptoken=next`;
    replies.inbox = folder('F');
    replies.delta = { value: [], '@odata.nextLink': link };
    const args = { deltaMode: true, sharedMailbox: team, outputVerbosity };
    const result = await call('search-emails', args);
    expect(result._meta.deltaToken).toBe(link);
    expect(result.content[0].text).toContain(`sharedMailbox=${team}`);
    replies.delta = { value: [] };
    const next = await call('search-emails', { ...args, deltaToken: link });
    expect(next.isError).toBeUndefined();
  }
);

test('a long wait while checking a shortcut keeps the folders and stops child reads', async () => {
  replies.mailFolders = { value: [folder('Sent', 1), folder('Spam', 1)] };
  replies.sentitems = { status: 429 };
  const result = await folders({ action: 'list' });
  expect(keys()).toEqual(['mailFolders', 'sentitems']);
  expect(result._meta).toMatchObject({ partial: true, folderCount: 2 });
  expect(result.content[0].text).toContain('120 seconds');
  // Neither was checked, so neither may be used by its path (#539).
  expect(result.content[0].text).toMatch(/Sent.*use the ID, not the path/);
  expect(result.content[0].text).toMatch(/Spam.*use the ID, not the path/);
  expect(result.content[0].text).toContain("couldn't check");
});

test.each([true, false])(
  'a later throttle keeps the folders already listed (top level %s)',
  async (top) => {
    const first = {
      value: [folder('Sent', 1)],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/next',
    };
    replies.mailFolders = top ? first : { value: [folder('A', 2)] };
    replies['A/children'] = first;
    replies.next = { status: 429 };
    const result = await folders({ action: 'list' });
    expect(keys()).toEqual(
      top ? ['mailFolders', 'next'] : ['mailFolders', 'A/children', 'next']
    );
    expect(result._meta).toMatchObject({
      partial: true,
      folderCount: top ? 1 : 2,
    });
    expect(result.content[0].text).toContain('120 seconds');
    expect(result.content[0].text).toContain('subfolders of "');
    expect(result.content[0].text).toContain('Sent');
  }
);
