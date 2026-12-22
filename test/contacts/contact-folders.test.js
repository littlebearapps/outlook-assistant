/**
 * #250: manage-contact `folder` wanted a contact folder ID, but nothing
 * listed contact folders. `list-folders` lists them (with child folders),
 * `folderName` resolves a name to an ID, and a folder ID is sent as one
 * path segment.
 */
const { contactsTools, handleListContacts } = require('../../contacts');
const graph = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { TOOLS } = require('../../tools');
const { classify } = require('../../utils/risk-classes');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const tool = contactsTools.find((t) => t.name === 'manage-contact');
const run = (args) => tool.handler(args);
const textOf = (result) => result.content[0].text;

/** Folder tree keyed by parent ('root' = the default Contacts folder). */
const TREE = {
  root: [
    { id: 'fam-id', displayName: 'Family', parentFolderId: 'root-id' },
    { id: 'work-id', displayName: 'Work', parentFolderId: 'root-id' },
  ],
  'fam-id': [
    { id: 'cousins-id', displayName: 'Cousins', parentFolderId: 'fam-id' },
  ],
  'work-id': [
    { id: 'clients-id', displayName: 'Clients', parentFolderId: 'work-id' },
    { id: 'work-fam-id', displayName: 'family', parentFolderId: 'work-id' },
  ],
  'cousins-id': [],
  'clients-id': [],
  'work-fam-id': [],
};

let folderCalls;

/** A page as callGraphAPIPaginated returns it, honouring maxCount. */
function page(items = [], maxCount = 0) {
  if (maxCount > 0 && items.length > maxCount) {
    return { value: items.slice(0, maxCount), hasMore: true };
  }
  return { value: items, hasMore: false };
}

function serveTree(tree) {
  graph.callGraphAPIPaginated.mockImplementation(
    (_t, _m, path, _params, maxCount) => {
      folderCalls.push(path);
      if (path === 'me/contactFolders') {
        return Promise.resolve(page(tree.root, maxCount));
      }
      const m = /^me\/contactFolders\/([^/]+)\/childFolders$/.exec(path);
      if (m) return Promise.resolve(page(tree[m[1]], maxCount));
      return Promise.reject(new Error(`unexpected path ${path}`));
    }
  );
}

/** A Graph client failure, shaped as utils/graph-api.js throws it. */
function graphFailure(status, code, detail = 'raw body detail') {
  const body = JSON.stringify({ error: { code, message: detail } });
  return Object.assign(
    new Error(`API call failed with status ${status}: ${body}`),
    { status, graphCode: code }
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  folderCalls = [];
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue('token');
  graph.callGraphAPI.mockResolvedValue({ value: [] });
});

afterEach(() => {
  console.error.mockRestore();
});

describe('manage-contact action=list-folders (#250)', () => {
  it('lists top-level and child folders with names, IDs and parent path', async () => {
    serveTree(TREE);

    const result = await run({ action: 'list-folders' });
    const text = textOf(result);

    expect(result.isError).toBeUndefined();
    expect(folderCalls).toContain('me/contactFolders');
    expect(folderCalls).toContain('me/contactFolders/fam-id/childFolders');
    expect(folderCalls).toContain('me/contactFolders/work-id/childFolders');
    expect(text).toContain('**Family**');
    expect(text).toContain('`fam-id`');
    expect(text).toMatch(/Family \/ Cousins.*`cousins-id`/);
    expect(text).toMatch(/Work \/ Clients.*`clients-id`/);
    expect(result._meta.count).toBe(5);
    expect(result._meta.folders).toEqual(
      expect.arrayContaining([
        { id: 'cousins-id', name: 'Cousins', path: 'Family / Cousins' },
      ])
    );
  });

  it('says when there are no folders besides the default one', async () => {
    serveTree({ root: [] });

    const result = await run({ action: 'list-folders' });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toMatch(/no contact folders/i);
    expect(textOf(result)).toMatch(/default Contacts folder/);
  });

  it('stops at a bounded depth and says so', async () => {
    // A chain deeper than the limit: d1 > d2 > ... > d9
    const tree = { root: [{ id: 'd1', displayName: 'D1' }] };
    for (let i = 1; i < 9; i++) {
      tree[`d${i}`] = [{ id: `d${i + 1}`, displayName: `D${i + 1}` }];
    }
    serveTree(tree);

    const result = await run({ action: 'list-folders' });

    expect(result._meta.count).toBeLessThan(9);
    expect(result._meta.truncated).toBe(true);
    expect(textOf(result)).toMatch(/levels? deep/i);
  });

  it('is classified read and never writes', () => {
    expect(classify('manage-contact', 'list-folders')).toBe('read');
  });

  it('is in the action enum, and folderName is in the schema', () => {
    const schema = TOOLS.find((t) => t.name === 'manage-contact').inputSchema;
    expect(schema.properties.action.enum).toContain('list-folders');
    expect(schema.properties.folderName.type).toBe('string');
  });
});

describe('manage-contact list with folderName (#250)', () => {
  it('resolves a folder name, case-insensitively, to its ID', async () => {
    serveTree(TREE);

    const result = await run({ action: 'list', folderName: 'COUSINS' });

    expect(result.isError).toBeUndefined();
    expect(graph.callGraphAPI).toHaveBeenCalledWith(
      'token',
      'GET',
      'me/contactFolders/cousins-id/contacts',
      null,
      expect.any(Object)
    );
    expect(textOf(result)).toContain('Family / Cousins');
  });

  it('lists the candidates when no folder has that name', async () => {
    serveTree(TREE);

    const result = await run({ action: 'list', folderName: 'Friends' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/No contact folder named "Friends"/);
    expect(text).toContain('Family / Cousins');
    expect(text).toContain('Work / Clients');
    expect(text).toMatch(/list-folders/);
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
  });

  it('refuses an ambiguous name and lists each match with its ID', async () => {
    serveTree(TREE);

    const result = await run({ action: 'list', folderName: 'family' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/More than one contact folder is named "family"/);
    expect(text).toMatch(/Family.*`fam-id`/);
    expect(text).toMatch(/Work \/ family.*`work-fam-id`/);
    expect(text).toMatch(/`folder`/);
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
  });

  it('treats "Contacts" as the default folder when no folder has that name', async () => {
    serveTree(TREE);

    const result = await run({ action: 'list', folderName: 'contacts' });

    expect(result.isError).toBeUndefined();
    expect(graph.callGraphAPI).toHaveBeenCalledWith(
      'token',
      'GET',
      'me/contacts',
      null,
      expect.any(Object)
    );
  });

  it('refuses folder and folderName together, before any Graph call', async () => {
    const result = await run({
      action: 'list',
      folder: 'fam-id',
      folderName: 'Family',
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/not both/);
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  });
});

describe('manage-contact list with a folder ID (#250)', () => {
  it('still lists contacts by folder ID', async () => {
    await handleListContacts({ folder: 'AAMkADc3=' });

    expect(graph.callGraphAPI).toHaveBeenCalledWith(
      'token',
      'GET',
      'me/contactFolders/AAMkADc3=/contacts',
      null,
      expect.any(Object)
    );
  });

  it.each([
    ['a slash', 'fam-id/../../users/x'],
    ['a dot segment', '..'],
    ['an encoded dot segment', '%2e%2E'],
    ['only whitespace', '   '],
  ])(
    'refuses an ID with %s, so it stays one path segment',
    async (_, folder) => {
      const result = await handleListContacts({ folder });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/folder ID/i);
      expect(textOf(result)).toMatch(/list-folders/);
      expect(graph.callGraphAPI).not.toHaveBeenCalled();
    }
  );
});

describe('list-folders truncation is reported only when something was left out (#250)', () => {
  /** A chain of `n` nested folders: c1 > c2 > ... > cn */
  function chain(n) {
    const tree = { root: [{ id: 'c1', displayName: 'C1' }] };
    for (let i = 1; i < n; i++) {
      tree[`c${i}`] = [{ id: `c${i + 1}`, displayName: `C${i + 1}` }];
    }
    return tree;
  }

  it('a tree exactly as deep as the limit is not truncated', async () => {
    serveTree(chain(5));

    const result = await run({ action: 'list-folders' });

    expect(result._meta.count).toBe(5);
    expect(result._meta.truncated).toBe(false);
    expect(textOf(result)).not.toMatch(/left out|may be missing/);
  });

  it('a folder below the depth limit is reported as left out', async () => {
    serveTree(chain(6));

    const result = await run({ action: 'list-folders' });

    expect(result._meta.count).toBe(5);
    expect(result._meta.truncated).toBe(true);
    expect(textOf(result)).toMatch(/5 levels deep/);
    expect(textOf(result)).toMatch(/left out/);
  });

  it('more top-level folders than the cap are reported as left out', async () => {
    const root = Array.from({ length: 251 }, (_, i) => ({
      id: `f${i}`,
      displayName: `F${i}`,
    }));
    serveTree({ root });

    const result = await run({ action: 'list-folders' });

    expect(result._meta.count).toBe(250);
    expect(result._meta.truncated).toBe(true);
  });

  it('exactly the cap says only that deeper folders may be missing', async () => {
    const root = Array.from({ length: 250 }, (_, i) => ({
      id: `f${i}`,
      displayName: `F${i}`,
    }));
    serveTree({ root });

    const result = await run({ action: 'list-folders' });

    expect(result._meta.count).toBe(250);
    expect(result._meta.truncated).toBe(false);
    expect(result._meta.possiblyIncomplete).toBe(true);
    expect(textOf(result)).toMatch(/may be missing/);
  });

  it('a folderName match from a cut-short walk carries the note', async () => {
    serveTree(chain(6));

    const result = await run({ action: 'list', folderName: 'C2' });

    expect(result.isError).toBeUndefined();
    expect(graph.callGraphAPI).toHaveBeenCalledWith(
      'token',
      'GET',
      'me/contactFolders/c2/contacts',
      null,
      expect.any(Object)
    );
    expect(textOf(result)).toMatch(/left out/);
    expect(textOf(result)).toMatch(/another folder with this name/i);
  });
});

describe('folderName that is empty (#250)', () => {
  it.each([[''], ['   ']])(
    'refuses %j as empty, before any Graph call',
    async (folderName) => {
      const result = await run({ action: 'list', folderName });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/`folderName` is empty/);
      expect(graph.callGraphAPI).not.toHaveBeenCalled();
      expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
    }
  );
});

describe('manage-contact list errors name the problem, not the Graph body (#250)', () => {
  it.each([
    [400, 'ErrorInvalidIdMalformed'],
    [404, 'ErrorItemNotFound'],
  ])(
    'a Graph %i on `folder` says there is no contact folder with that ID',
    async (status, code) => {
      graph.callGraphAPI.mockRejectedValue(graphFailure(status, code));

      const result = await run({ action: 'list', folder: 'Family' });
      const text = textOf(result);

      expect(result.isError).toBe(true);
      expect(text).toMatch(/No contact folder with that ID/);
      expect(text).toMatch(/Next step: .*list-folders/);
      expect(text).toMatch(/folderName/);
      expect(text).not.toMatch(/raw body detail/);
    }
  );

  it('a Graph 404 on a folder resolved from folderName says the same', async () => {
    serveTree(TREE);
    graph.callGraphAPI.mockRejectedValue(
      graphFailure(404, 'ErrorItemNotFound')
    );

    const result = await run({ action: 'list', folderName: 'Cousins' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/No contact folder with that ID/);
    expect(textOf(result)).not.toMatch(/raw body detail/);
  });

  it('a Graph 400 with no folder is a plain failure, not "no folder"', async () => {
    graph.callGraphAPI.mockRejectedValue(graphFailure(400, 'BadRequest'));

    const result = await run({ action: 'list' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).not.toMatch(/No contact folder/);
    expect(text).toMatch(/Error listing contacts \(400 BadRequest\)/);
    expect(text).toMatch(/Next step:/);
    expect(text).not.toMatch(/raw body detail/);
  });

  it('a 403 gets the access error with its next step', async () => {
    graph.callGraphAPI.mockRejectedValue(
      graphFailure(403, 'ErrorAccessDenied')
    );

    const result = await run({ action: 'list', folder: 'fam-id' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/refused/);
    expect(text).toMatch(/403 ErrorAccessDenied/);
    expect(text).toMatch(/action=about/);
    expect(text).not.toMatch(/No contact folder/);
  });

  it('a 401 asks for sign-in', async () => {
    graph.callGraphAPI.mockRejectedValue(
      Object.assign(new Error('UNAUTHORIZED'), { status: 401 })
    );

    const result = await run({ action: 'list', folder: 'fam-id' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/Authentication required/);
  });

  it('a 503 reports status and code only, with a next step', async () => {
    graph.callGraphAPI.mockRejectedValue(
      graphFailure(503, 'ServiceUnavailable')
    );

    const result = await run({ action: 'list', folder: 'fam-id' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/Error listing contacts \(503 ServiceUnavailable\)/);
    expect(text).toMatch(/Next step:/);
    expect(text).not.toMatch(/raw body detail/);
  });
});

describe('manage-contact list-folders errors (#250)', () => {
  it('a 503 reports status and code only, with a next step', async () => {
    graph.callGraphAPIPaginated.mockRejectedValue(
      graphFailure(503, 'ServiceUnavailable')
    );

    const result = await run({ action: 'list-folders' });
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(
      /Error listing contact folders \(503 ServiceUnavailable\)/
    );
    expect(text).toMatch(/Next step:/);
    expect(text).not.toMatch(/raw body detail/);
  });

  it('a 403 gets the access error', async () => {
    graph.callGraphAPIPaginated.mockRejectedValue(
      graphFailure(403, 'ErrorAccessDenied')
    );

    const result = await run({ action: 'list-folders' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/403 ErrorAccessDenied/);
    expect(textOf(result)).toMatch(/action=about/);
  });

  it('a 401 asks for sign-in', async () => {
    graph.callGraphAPIPaginated.mockRejectedValue(
      Object.assign(new Error('UNAUTHORIZED'), { status: 401 })
    );

    const result = await run({ action: 'list-folders' });

    expect(textOf(result)).toMatch(/Authentication required/);
  });
});

// #412: list wording gaps found in the v3.14.3 live test (F7).
describe('manage-contact list wording (#412)', () => {
  const { RETRY_NEXT_STEP } = require('../../utils/graph-failure');
  const alice = {
    id: 'c1',
    displayName: 'Alice',
    emailAddresses: [{ address: 'alice@example.com' }],
  };

  /** Contacts listing returns `contacts`; the folder lookup `folder`. */
  function serve({ contacts = [], folder }) {
    graph.callGraphAPI.mockImplementation((_t, _m, path) => {
      if (/\/contacts$/.test(path) || path === 'me/contacts') {
        return Promise.resolve({
          value: contacts,
          '@odata.count': contacts.length,
        });
      }
      if (folder instanceof Error) return Promise.reject(folder);
      return Promise.resolve(folder);
    });
  }

  it('names the folder when listing by folder ID, with one cheap lookup', async () => {
    serve({
      contacts: [alice],
      folder: { id: 'fam-id', displayName: 'Family' },
    });

    const result = await run({ action: 'list', folder: 'fam-id' });
    const text = textOf(result);

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/\*\*Folder\*\*: Family\n/);
    expect(text).toContain('Alice');
    expect(graph.callGraphAPI).toHaveBeenCalledWith(
      'token',
      'GET',
      'me/contactFolders/fam-id',
      null,
      { $select: 'displayName' }
    );
  });

  it("still lists the contacts when the folder name can't be read", async () => {
    serve({
      contacts: [alice],
      folder: graphFailure(503, 'ServiceUnavailable'),
    });

    const result = await run({ action: 'list', folder: 'fam-id' });
    const text = textOf(result);

    expect(result.isError).toBeUndefined();
    expect(text).not.toMatch(/\*\*Folder\*\*/);
    expect(text).toContain('Alice');
    expect(text).not.toMatch(/503|raw body detail/);
  });

  it('says plainly that a named folder has no contacts', async () => {
    serve({ contacts: [], folder: { id: 'fam-id', displayName: 'Family' } });

    const text = textOf(await run({ action: 'list', folder: 'fam-id' }));

    expect(text).toMatch(/No contacts in the folder "Family"\./);
  });

  it('says plainly that a folder whose name is unknown has no contacts', async () => {
    serve({ contacts: [], folder: graphFailure(404, 'ErrorItemNotFound') });

    const text = textOf(await run({ action: 'list', folder: 'fam-id' }));

    expect(text).toMatch(/No contacts in the folder with ID `fam-id`\./);
  });

  it('says plainly that the default Contacts folder is empty', async () => {
    serve({ contacts: [] });

    const text = textOf(await run({ action: 'list' }));

    expect(text).toMatch(/No contacts in the default Contacts folder\./);
    // No folder lookup without a folder
    expect(graph.callGraphAPI).toHaveBeenCalledTimes(1);
  });

  it('says a page past the end is empty, not the folder', async () => {
    graph.callGraphAPI.mockResolvedValue({ value: [], '@odata.count': 3 });

    const text = textOf(await run({ action: 'list', skip: 10 }));

    expect(text).toMatch(
      /No contacts at offset 10 \(past the end of the list\)\./
    );
    expect(text).not.toMatch(/No contacts in/);
  });

  // #412 (live F2): past the end Graph returns `@odata.count` equal to
  // `$skip`, so a folder of 123 read at skip 500 said "0 of 500" and
  // "there are 500 in total". The count is not trusted there.
  it.each([
    [500, 500],
    [5, 5],
    [200, 200],
  ])(
    'skip %i past the end (Graph says count %i): no total is stated',
    async (skip, graphCount) => {
      graph.callGraphAPI.mockResolvedValue({
        value: [],
        '@odata.count': graphCount,
      });

      const result = await run({ action: 'list', count: 3, skip });
      const text = textOf(result);

      expect(text).toContain(`**Showing**: 0 (offset ${skip})`);
      expect(text).toContain(
        `No contacts at offset ${skip} (past the end of the list).`
      );
      expect(text).not.toMatch(/ of \d+/);
      expect(text).not.toMatch(/in total/);
      expect(text).not.toMatch(/More available/);
      expect(result._meta.totalAvailable).toBeUndefined();
    }
  );

  it('a page inside the list still shows the total (control)', async () => {
    graph.callGraphAPI.mockResolvedValue({
      value: [{ id: 'c1', displayName: 'Ann' }],
      '@odata.count': 123,
    });

    const result = await run({ action: 'list', count: 3, skip: 122 });

    expect(textOf(result)).toContain('**Showing**: 1 of 123 (offset 122)');
    expect(result._meta.totalAvailable).toBe(123);
  });

  // #486: Graph links on from an exactly full page even when it is the last.
  const TWO = [
    { id: 'c1', displayName: 'Ann' },
    { id: 'c2', displayName: 'Bob' },
  ];
  const LINK = 'https://graph.microsoft.com/v1.0/me/contacts?$skip=2';

  it('the last contacts fill the page: the total settles it, whatever the link', async () => {
    graph.callGraphAPI.mockResolvedValue({
      value: TWO,
      '@odata.count': 2,
      '@odata.nextLink': LINK,
    });

    const result = await run({ action: 'list', count: 2 });

    expect(textOf(result)).toContain('**Showing**: 2 of 2');
    expect(textOf(result)).not.toMatch(/more/i);
    expect(result._meta.hasMore).toBe(false);
  });

  it('the total counts contacts beyond the page: more available', async () => {
    graph.callGraphAPI.mockResolvedValue({
      value: TWO,
      '@odata.count': 5,
    });

    const result = await run({ action: 'list', count: 2 });

    expect(textOf(result)).toContain('**More available**: pass `skip: 2`');
    expect(result._meta.hasMore).toBe(true);
  });

  it('no total, only a link: there may be more', async () => {
    graph.callGraphAPI.mockResolvedValue({
      value: TWO,
      '@odata.nextLink': LINK,
    });

    const result = await run({ action: 'list', count: 2 });

    expect(textOf(result)).toContain(
      '**There may be more**: pass `skip: 2` to fetch the next page'
    );
    expect(result._meta.hasMore).toBe(true);
  });

  it.each([
    [50, true],
    [100, false],
    [500, false],
  ])('count: %i, offers a bigger page: %s', async (count, offered) => {
    graph.callGraphAPI.mockResolvedValue({
      value: [{ id: 'c1', displayName: 'Ann' }],
      '@odata.count': 123,
    });

    const text = textOf(await run({ action: 'list', count }));

    expect(text).toContain('**More available**: pass `skip: 1`');
    expect(text.includes('raise the page size')).toBe(offered);
  });

  it.each([
    ['list', () => graph.callGraphAPI],
    ['list-folders', () => graph.callGraphAPIPaginated],
  ])('%s failures use the shared retry next step', async (action, mock) => {
    mock().mockRejectedValue(graphFailure(503, 'ServiceUnavailable'));

    const text = textOf(await run({ action }));

    expect(text).toContain(RETRY_NEXT_STEP);
    expect(text).not.toMatch(/Try again in a moment/);
  });
});
