/** A change must take every field. A read can answer with a note (#605). */
jest.mock('../../utils/graph-api');

const os = require('os');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const graph = require('../../utils/graph-api');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const { supportsDryRun } = require('../../utils/risk-classes');
const { batchThrough } = require('../helpers/graph-batch');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const { wellKnownFolder } = require('../helpers/well-known-folders');

const dispatch = createRequestHandler(TOOLS);
const FILE = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: 'notes.txt',
  contentType: 'text/plain',
  contentBytes: Buffer.from('Hello').toString('base64'),
};
const RULE = { id: 'r1', displayName: 'Tidy', sequence: 2, isEnabled: true };
const CONTACT = { id: 'c1', displayName: 'Ann' };
const SENDER = { emailAddress: 'news@example.com' };
const VIEW = { messageId: 'm1', attachmentId: FILE.id };
const DATE = '2027-01-01T10:00:00Z';

async function run(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return { ...result, text: result.content[0].text };
}

useScratchTmpdir();
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  const answer = (_token, method, path, body) => {
    if (method !== 'GET') return { id: 'new', ...body };
    if (path.endsWith('/messageRules')) return { value: [RULE] };
    if (path.endsWith('/contacts')) return { value: [CONTACT] };
    if (path.endsWith('/contacts/c1')) return CONTACT;
    if (path.endsWith('/attachments/a1')) return FILE;
    if (path.endsWith('/overrides')) {
      return {
        value: [
          { id: 'o1', senderEmailAddress: { address: SENDER.emailAddress } },
        ],
      };
    }
    return (
      wellKnownFolder(method, path) || {
        value: [],
        id: 'f1',
        displayName: 'Temp',
      }
    );
  };
  graph.callGraphAPI.mockImplementation(answer);
  graph.callGraphAPIPaginated.mockImplementation(answer);
  graph.callGraphAPIBatch.mockImplementation(batchThrough(graph.callGraphAPI));
});
afterEach(() => {
  config.READ_ONLY = false;
  jest.restoreAllMocks();
});

const CREATE = { name: 'New', containsSubject: 'Bills', markAsRead: true };
const REORDER = { ruleName: 'Tidy', sequence: 1 };
const DELETE = { id: 'c1' };
const MOVE = { emailIds: 'm1', targetFolderId: 'f1' };

test.each([
  ['folders', 'create', { name: 'New' }, 'targetFolder', 'Projects', 'move'],
  ['folders', 'create', { name: 'New' }, 'targetFolderId', 'f1', 'move'],
  ['folders', 'create', { name: 'New' }, 'folder', 'Projects', 'stats'],
  ['folders', 'create', { name: 'New' }, 'folderName', 'Temp', 'delete'],
  ['folders', 'create', { name: 'New' }, 'folderId', 'f1', 'stats'],
  ['folders', 'move', MOVE, 'parentFolder', 'Projects', 'create'],
  ['folders', 'delete', { folderId: 'f1' }, 'folder', 'Projects', 'stats'],
  ['manage-rules', 'create', CREATE, 'ruleId', 'r1', 'update'],
  [
    'manage-rules',
    'update',
    { ruleId: 'r1', name: 'New' },
    'includeDetails',
    true,
    'list',
  ],
  ...[false, 'false', 0].map((value) => [
    'manage-rules',
    'reorder',
    REORDER,
    'isEnabled',
    value,
    'update',
  ]),
  ['manage-rules', 'delete', { ruleId: 'r1' }, 'displayName', 'New', 'update'],
  [
    'manage-contact',
    'create',
    { displayName: 'Ann' },
    'folderName',
    'Clients',
    'list',
  ],
  [
    'manage-contact',
    'update',
    { id: 'c1', notes: 'Hi' },
    'query',
    'Ann',
    'search',
  ],
  ['manage-contact', 'delete', DELETE, 'email', 'bob@example.com', 'update'],
  [
    'manage-category',
    'create',
    { displayName: 'Blue' },
    'categoryId',
    'b',
    'update',
  ],
  ...['update', 'set'].map((action) => [
    'manage-category',
    action,
    { categoryId: 'b', color: 'preset1' },
    'outputVerbosity',
    'full',
    'list',
  ]),
  ['manage-category', 'delete', { id: 'b' }, 'displayName', 'Red', 'update'],
  ['manage-category', 'delete', { id: 'b' }, 'color', 'preset1', 'update'],
  ['manage-focused-inbox', 'set', SENDER, 'outputVerbosity', 'minimal', 'list'],
  ['manage-focused-inbox', 'delete', SENDER, 'name', 'Ann', 'set'],
  ['manage-focused-inbox', 'delete', SENDER, 'classifyAs', 'other', 'set'],
  ...['mark-read', 'mark-unread', 'unflag', 'complete'].flatMap((action) =>
    ['startDateTime', 'dueDateTime'].map((field) => [
      'update-email',
      action,
      { id: 'm1' },
      field,
      DATE,
      'flag',
    ])
  ),
])(
  '%s %s refuses %s with %s = %j',
  async (tool, action, plain, field, value, owner) => {
    const args = { action, ...plain, [field]: value };
    const result = await run(tool, args);
    if (supportsDryRun(tool, action)) {
      const preview = await run(tool, { ...args, dryRun: true });
      expect(preview.text).toContain(`does not take ${field}`);
      expect(preview).toEqual(result);
    }
    expect(result.text).toContain(
      `${tool} action=${action} does not take ${field}`
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`action=${owner}`);
    if (tool === 'folders' && action === 'create') {
      expect(result.text).toMatch(/parentFolder.*parentFolderId/);
    }
    if (
      action === 'delete' &&
      ['email', 'displayName', 'folder', 'name'].includes(field)
    ) {
      expect(result.text).toMatch(/check.*user/i);
    }
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
    expect(graph.callGraphAPI).not.toHaveBeenCalled();
    expect(graph.callGraphAPIBatch).not.toHaveBeenCalled();
    expect(graph.callGraphAPIPaginated).not.toHaveBeenCalled();
  }
);

test.each([
  ['manage-contact', {}, { query: 'Zed' }],
  ['manage-contact', { action: 'list-folders' }, { count: 5 }],
  ['manage-contact', { action: 'get', id: 'c1' }, { email: 'bob@example.com' }],
  ...['minimal', 'standard', 'full'].map((outputVerbosity) => [
    'manage-contact',
    { action: 'search', query: 'Ann', outputVerbosity },
    { folderName: 'Clients', skip: 1 },
  ]),
  ['folders', { action: null }, { parentFolder: 'Temp' }],
  ['folders', { action: 'stats' }, { includeChildren: true }],
  ['manage-rules', {}, { isEnabled: false }],
  ['manage-category', {}, { categoryId: 'b' }],
  ['manage-category', {}, { color: 'preset1' }],
  ['manage-focused-inbox', {}, SENDER],
  [
    'attachments',
    { messageId: 'm1' },
    { outputDir: '/private', attachmentId: 'a1' },
  ],
  ['attachments', { action: 'view', ...VIEW }, { savePath: '/private' }],
])('%s %j names %j above the same answer', async (tool, plain, extra) => {
  config.READ_ONLY = true;
  const before = await run(tool, plain);
  expect(before.isError).toBeFalsy();
  const result = await run(tool, { ...plain, ...extra });
  expect(result.isError).toBeFalsy();
  const [note] = result.text.split('\n');
  expect(note).toMatch(/^> .*not applied/);
  for (const field of Object.keys(extra)) {
    expect(note).toContain(`\`${field}\``);
  }
  if (tool === 'attachments') {
    expect(note).toMatch(/nothing was saved.*action=download/i);
    expect(note).not.toContain('/private');
  }
  expect(result.text).toBe(`${note}\n\n${before.text}`);
  expect(result._meta).toEqual({
    ...before._meta,
    unappliedFields: Object.keys(extra),
  });
});

test.each([
  ['folders', { action: 'move', ...MOVE }, 'sourceFolder', 'Old'],
  ['manage-contact', { action: 'delete', ...DELETE, dryRun: true }, 'count', 3],
])(
  '%s still accepts the documented unused field %s %s',
  async (tool, args, field, value) => {
    const result = await run(tool, { ...args, [field]: value });
    expect(result.isError).toBeFalsy();
    if (args.dryRun) {
      expect(result.text).toMatch(/^DRY RUN — nothing was changed/);
      expect(result.text.match(/^DRY RUN/gm)).toHaveLength(1);
    }
    expect(result.text).toContain(`\`${field}\` was not applied`);
    expect(result._meta.unappliedFields).toEqual([field]);
  }
);

test('failed reads carry only the error', async () => {
  const result = await run('attachments', {
    action: 'view',
    messageId: 'm1',
    savePath: '/private',
  });
  expect(result.isError).toBe(true);
  expect(result.text).not.toMatch(/not applied|nothing was saved/i);
});

test('the field check comes before the session limit', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    OUTLOOK_MAX_MANAGE_RULES_PER_SESSION: '0',
  });
  const args = { action: 'reorder', ...REORDER };
  const bad = await run('manage-rules', { ...args, isEnabled: false });
  expect(bad.text).toContain('does not take isEnabled');
  expect((await run('manage-rules', args)).text).toContain('is blocked');
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
});

test('read-only mode and unsupported previews still take precedence', async () => {
  const args = {
    action: 'reorder',
    ...REORDER,
    dryRun: true,
    isEnabled: false,
  };
  config.READ_ONLY = true;
  expect((await run('manage-rules', args)).text).toContain('read-only mode');
  config.READ_ONLY = false;
  expect((await run('manage-rules', args)).text).toContain(
    'dryRun is not supported'
  );
});

test.each([
  [
    'manage-rules',
    {
      action: 'delete',
      ruleId: 'r1',
      sequence: 0,
      isEnabled: true,
      markAsRead: false,
    },
  ],
  [
    'folders',
    { action: 'move', ...MOVE, folderName: ' ', includeChildren: false },
  ],
  [
    'manage-contact',
    {
      action: 'delete',
      ...DELETE,
      email: false,
      emails: [' '],
      count: 0,
      query: null,
    },
  ],
  [
    'manage-category',
    {
      action: 'delete',
      categoryId: 'b',
      outputVerbosity: 'standard',
      displayName: 0,
    },
  ],
  [
    'manage-focused-inbox',
    { action: 'delete', ...SENDER, classifyAs: 'focused' },
  ],
  [
    'update-email',
    { action: 'flag', id: 'm1', ids: ['m1'], dueDateTime: DATE },
  ],
  ['manage-category', { action: 'delete', id: 'b', color: 'preset0' }],
  ['manage-category', { action: 'list', color: 'preset0' }],
  ['attachments', { action: 'view', ...VIEW, savePath: ' ', outputDir: null }],
])('%s still takes aliases, defaults and fillers %j', async (tool, args) => {
  const result = await run(tool, args);
  expect(result.isError).toBeFalsy();
  expect(result.text).not.toContain('not applied');
  expect(result._meta?.unappliedFields).toBeUndefined();
});

test.each(['savePath', 'outputDir'])(
  'download still saves with %s',
  async (field) => {
    const result = await run('attachments', {
      action: 'download',
      ...VIEW,
      [field]: os.tmpdir(),
    });
    expect(result._meta.savedPath).toContain(os.tmpdir());
  }
);
