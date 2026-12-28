/**
 * The folder tree of `access-shared-mailbox` with `listFolders` (#541): the
 * folders came in the order they were read, level by level, so a subfolder
 * was drawn under whichever top-level folder came last.
 *
 * Whole calls through the dispatcher and the real Graph client, against a
 * local server holding the folders.
 */
const config = require('../../config');
const { ENDPOINT, startGraphStub, json } = require('../helpers/graph-stub');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

enableSharedMailbox();

const call = createRequestHandler(TOOLS);
const { USE_TEST_MODE, GRAPH_API_ENDPOINT } = config;
const MAILBOX = 'team@example.com';

/** Two top-level folders with children in both, and three levels. */
const TREE = [
  ['clients', 'Clients', null],
  ['projects', 'Projects', null],
  ['archive', 'Old mail', null],
  ['acme', 'Acme', 'clients'],
  ['beta', 'Beta', 'clients'],
  ['2026', '2026', 'projects'],
  ['bills', 'Bills', 'acme'],
  ['june', 'June', '2026'],
];

let stub;
/** `[id, name, parent ID]` of each folder. */
let tree;
/** IDs of folders whose subfolders can't be listed. */
let closed;
/** What Graph says a folder's parent is, when that isn't its place in `tree`. */
let parentSaid;

const folderBody = ([id, displayName, parent]) => ({
  id,
  displayName,
  parentFolderId: id in parentSaid ? parentSaid[id] : (parent ?? 'root'),
  childFolderCount: tree.filter((f) => f[2] === id).length,
  totalItemCount: 3,
  unreadItemCount: id === 'acme' ? 1 : 0,
});

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  config.USE_TEST_MODE = false;
  config.GRAPH_API_ENDPOINT = ENDPOINT;
  tree = TREE;
  closed = new Set();
  parentSaid = {};
  stub = await startGraphStub((req, res) => {
    const [, parent = null] =
      /\/mailFolders(?:\/([^/]+)\/childFolders)?$/.exec(req.path) || [];
    const listing = /\/(?:mailFolders|childFolders)$/.test(req.path);
    if (!listing || closed.has(parent)) {
      const status = listing ? 403 : 404;
      json(res, { error: { code: 'ErrorAccessDenied' } }, status);
      return;
    }
    json(res, { value: tree.filter((f) => f[2] === parent).map(folderBody) });
  });
});

afterEach(async () => {
  await stub.stop();
  Object.assign(config, { USE_TEST_MODE, GRAPH_API_ENDPOINT });
  jest.restoreAllMocks();
});

const run = (name, args) =>
  call({ method: 'tools/call', params: { name, arguments: args }, id: 1 });

const listShared = (args) =>
  run('access-shared-mailbox', {
    sharedMailbox: MAILBOX,
    listFolders: true,
    ...args,
  });

/** The tree's folder lines, as `[level, name]`. */
const drawn = (result) =>
  result.content[0].text
    .split('\n')
    .map((line) => /^((?: {2})*)- (.*?) \(3 items/.exec(line))
    .filter(Boolean)
    .map(([, indent, name]) => [indent.length / 2, name]);

describe('access-shared-mailbox listFolders', () => {
  test.each(['minimal', 'standard', 'full'])(
    '%s: each subfolder is directly under its own parent',
    async (outputVerbosity) => {
      expect(drawn(await listShared({ outputVerbosity }))).toEqual([
        [0, 'Clients'],
        [1, 'Acme'],
        [2, 'Bills'],
        [1, 'Beta'],
        [0, 'Projects'],
        [1, '2026'],
        [2, 'June'],
        [0, 'Old mail'],
      ]);
    }
  );

  test('a slash in a name is not a level', async () => {
    tree = [
      ['a', 'Sales/Support', null],
      ['b', 'Q1/Q2', 'a'],
      ['c', 'Inbox', null],
    ];
    const result = await listShared();
    expect(drawn(result)).toEqual([
      [0, 'Sales/Support'],
      [1, 'Q1/Q2'],
      [0, 'Inbox'],
    ]);
    expect(result.content[0].text).toMatch(
      /^ {2}- Q1\/Q2 .*\[id: b\] \(use the ID, not the path\)$/m
    );
  });

  test('the place is where Graph listed it, whatever parent ID it gave', async () => {
    const plain = drawn(await listShared());
    parentSaid = { acme: undefined, 2026: 'another-form-of-the-id' };
    expect(drawn(await listShared())).toEqual(plain);
    expect(plain).toHaveLength(TREE.length);
  });

  test('a branch that could not be listed leaves the rest in place', async () => {
    closed.add('acme');
    const result = await listShared();
    expect(drawn(result).map(([, name]) => name)).toEqual([
      'Clients',
      'Acme',
      'Beta',
      'Projects',
      '2026',
      'June',
      'Old mail',
    ]);
    expect(result.content[0].text).toContain('**Folders**: 7 (partial)');
    expect(result._meta).toMatchObject({
      partial: true,
      warnings: [expect.stringContaining('"Clients/Acme" [id: acme]')],
    });
  });

  test('_meta keeps its order and its paths, and one request goes per parent', async () => {
    const { _meta } = await listShared();
    expect(_meta.folders.map((f) => f.folderPath)).toEqual([
      'Clients',
      'Projects',
      'Old mail',
      'Clients/Acme',
      'Clients/Beta',
      'Projects/2026',
      'Clients/Acme/Bills',
      'Projects/2026/June',
    ]);
    expect(stub.seen('GET', 'childFolders')).toHaveLength(4);
  });
});

test('folders list draws the same tree', async () => {
  parentSaid = { acme: undefined };
  const { content } = await run('folders', {
    action: 'list',
    includeChildren: true,
    sharedMailbox: MAILBOX,
  });
  const names = drawn(await listShared()).map(([l, n]) => '  '.repeat(l) + n);
  expect(names).toHaveLength(TREE.length);
  const lines = content[0].text.split('\n').filter((l) => l.includes('[id: '));
  expect(lines.map((l) => l.replace(/ \[id: .*/, ''))).toEqual(names);
});
