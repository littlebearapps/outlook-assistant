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

function serveTree(tree) {
  graph.callGraphAPIPaginated.mockImplementation((_t, _m, path) => {
    folderCalls.push(path);
    if (path === 'me/contactFolders') {
      return Promise.resolve({ value: tree.root, hasMore: false });
    }
    const m = /^me\/contactFolders\/([^/]+)\/childFolders$/.exec(path);
    if (m) {
      return Promise.resolve({ value: tree[m[1]] || [], hasMore: false });
    }
    return Promise.reject(new Error(`unexpected path ${path}`));
  });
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
