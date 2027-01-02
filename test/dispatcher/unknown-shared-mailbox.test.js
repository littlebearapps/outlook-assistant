/**
 * A mistyped `sharedMailbox` (#499): Graph answers 404 ErrorInvalidUser, and
 * every tool that takes one must point at that address, not at recipients,
 * message IDs or folders. A 404 with any other code, and a call on the
 * signed-in mailbox, keep their own advice.
 */
jest.mock('../../utils/graph-api', () => {
  const actual = jest.requireActual('../../utils/graph-api');
  const { batchThrough } = require('../helpers/graph-batch');
  const callGraphAPI = jest.fn();
  return {
    ...actual,
    callGraphAPI,
    callGraphAPIBatch: jest.fn(batchThrough(callGraphAPI)),
    callGraphAPIPaginated: jest.fn(),
    callGraphAPIRaw: jest.fn(),
  };
});

const os = require('os');
const graphApi = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox('send');

const call = createRequestHandler(TOOLS);
const TYPO = 'taem@example.com';
const ID = 'AAMkAGI2THVSAAA=';
const FOLDER_ID = 'A'.repeat(80);
const ADVICE = `Next step: Microsoft Graph doesn't recognise "${TYPO}" as a mailbox: check the spelling of \`sharedMailbox\``;

const compose = { to: 'a@example.com', subject: 's', body: 'b' };
const draft = (args) => ['draft', { id: ID, ...args }];
const search = (args) => ['search-emails', args];
const exportOf = (args) => ['export', { outputDir: os.tmpdir(), ...args }];
const folders = (args) => ['folders', args];

/** Every way of reaching Graph with `sharedMailbox`, by tool. */
const CASES = {
  'send-email': ['send-email', compose],
  'send-email, checked': ['send-email', { ...compose, checkRecipients: true }],
  'send-email, checked dry run': [
    'send-email',
    { ...compose, checkRecipients: true, dryRun: true },
  ],
  'draft create': ['draft', { action: 'create', ...compose }],
  'draft create, checked': [
    'draft',
    { action: 'create', ...compose, checkRecipients: true },
  ],
  'draft update': draft({ action: 'update', subject: 's' }),
  'draft update of the body': draft({ action: 'update', body: 'b' }),
  'draft send': draft({ action: 'send' }),
  'draft delete': draft({ action: 'delete' }),
  'draft reply': draft({ action: 'reply', comment: 'c' }),
  'draft reply-all': draft({ action: 'reply-all', comment: 'c', cc: 'c@x.co' }),
  'draft forward': draft({ action: 'forward', to: 'a@example.com' }),

  'search listing': search({}),
  'search from + subject': search({ from: 'a@example.com', subject: 's' }),
  'search query': search({ query: 'invoice' }),
  'search expression': search({ searchExpression: 'invoice' }),
  'search with filters only': search({ unreadOnly: true }),
  'search with dates': search({ receivedAfter: '2026-01-01' }),
  'search all folders': search({ query: 'x', searchAllFolders: true }),
  'search in a named folder': search({ query: 'x', folder: 'Projects' }),
  'search in a folder ID': search({ query: 'x', folder: FOLDER_ID }),
  'search by Message-ID': search({ internetMessageId: '<a@example.com>' }),
  'search delta': search({ deltaMode: true }),
  'search delta in a named folder': search({ deltaMode: true, folder: 'P/Q' }),
  'search conversations': search({ groupByConversation: true }),
  'search one conversation': search({ conversationId: ID }),

  'read-email': ['read-email', { id: ID }],
  'read-email headers': ['read-email', { id: ID, headersMode: true }],

  'attachments list': ['attachments', { action: 'list', messageId: ID }],
  'attachments view': [
    'attachments',
    { action: 'view', messageId: ID, attachmentId: ID },
  ],
  'attachments download': [
    'attachments',
    { action: 'download', messageId: ID, attachmentId: ID },
  ],

  'mark-read': ['update-email', { action: 'mark-read', id: ID }],
  'mark-unread': ['update-email', { action: 'mark-unread', id: ID }],
  'flag several': ['update-email', { action: 'flag', ids: [ID, 'AAMkB='] }],
  unflag: ['update-email', { action: 'unflag', id: ID }],
  complete: ['update-email', { action: 'complete', id: ID }],

  'categorise several': [
    'apply-category',
    { messageIds: [ID, 'AAMkB='], categories: ['Red'] },
  ],
  'add a category': [
    'apply-category',
    { messageId: ID, categories: ['Red'], action: 'add' },
  ],

  'export message': exportOf({ target: 'message', id: ID }),
  'export messages': exportOf({ target: 'messages', emailIds: [ID, 'AAMkB='] }),
  'export a search': exportOf({
    target: 'messages',
    searchQuery: { folder: 'Projects' },
  }),
  'export conversation': exportOf({
    target: 'conversation',
    conversationId: ID,
  }),
  'export mime': exportOf({ target: 'mime', id: ID }),

  'folders list': folders({ action: 'list' }),
  'folders create': folders({ action: 'create', name: 'N' }),
  'folders create under a named folder': folders({
    action: 'create',
    name: 'N',
    parentFolder: 'Projects',
  }),
  'folders create under a folder ID': folders({
    action: 'create',
    name: 'N',
    parentFolderId: FOLDER_ID,
  }),
  'folders move': folders({
    action: 'move',
    emailIds: ID,
    targetFolder: 'Projects',
  }),
  'folders move to a folder ID': folders({
    action: 'move',
    emailIds: ID,
    targetFolderId: FOLDER_ID,
  }),
  'folders stats': folders({ action: 'stats', folder: 'inbox' }),
  'folders stats by ID': folders({ action: 'stats', folderId: FOLDER_ID }),
  'folders delete': folders({ action: 'delete', folderName: 'Projects' }),
  'folders delete by ID': folders({ action: 'delete', folderId: FOLDER_ID }),

  'access-shared-mailbox': ['access-shared-mailbox', {}],
  'access-shared-mailbox, a well-known folder': [
    'access-shared-mailbox',
    { folder: 'archive' },
  ],
  'access-shared-mailbox, a folder ID': [
    'access-shared-mailbox',
    { folderId: FOLDER_ID },
  ],
  'access-shared-mailbox folders': [
    'access-shared-mailbox',
    { listFolders: true },
  ],
};
const cases = Object.entries(CASES).map(([label, [tool, args]]) => ({
  label,
  tool,
  args,
}));
const COMPOSE_TOOLS = ['send-email', 'draft'];

function failWith(code) {
  const fail = () =>
    Promise.reject(
      Object.assign(
        new Error(
          `API call failed with status 404: {"error":{"code":"${code}","message":"secret body text"}}`
        ),
        { status: 404, graphCode: code }
      )
    );
  graphApi.callGraphAPI.mockImplementation(fail);
  graphApi.callGraphAPIPaginated.mockImplementation(fail);
  graphApi.callGraphAPIRaw.mockImplementation(fail);
}

async function run(tool, args) {
  const result = await call({
    method: 'tools/call',
    params: { name: tool, arguments: args },
    id: 1,
  });
  // Not vacuous: the call got as far as Graph
  expect(
    [
      graphApi.callGraphAPI,
      graphApi.callGraphAPIPaginated,
      graphApi.callGraphAPIRaw,
    ].some((fn) => fn.mock.calls.length > 0)
  ).toBe(true);
  expect(result.isError).toBe(true);
  return result.content[0].text;
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test('every tool that takes `sharedMailbox` is covered', () => {
  const taking = TOOLS.filter((t) => t.inputSchema.properties?.sharedMailbox);
  const covered = new Set(cases.map((c) => c.tool));
  expect(taking.map((t) => t.name).filter((n) => !covered.has(n))).toEqual([]);
});

test.each(cases)(
  '$label: 404 ErrorInvalidUser points at the address',
  async ({ tool, args }) => {
    failWith('ErrorInvalidUser');
    const text = await run(tool, { ...args, sharedMailbox: TYPO });

    expect(text).toContain(ADVICE);
    expect(text.match(/Next step:/g)).toHaveLength(1);
    expect(text).not.toMatch(
      /recipients and content|find a current|look up a current|folders` action=list|listFolders|may be stale|moved or deleted/
    );
    expect(text).not.toContain('secret body text');
  }
);

test.each(cases.filter((c) => !COMPOSE_TOOLS.includes(c.tool)))(
  '$label: the same through the `email` alias',
  async ({ tool, args }) => {
    failWith('ErrorInvalidUser');
    expect(await run(tool, { ...args, email: TYPO })).toContain(ADVICE);
  }
);

test.each(cases)(
  '$label: a 404 with another code is not blamed on the address',
  async ({ tool, args }) => {
    failWith('ErrorItemNotFound');
    const text = await run(tool, { ...args, sharedMailbox: TYPO });
    expect(text).not.toContain('the spelling of `sharedMailbox`');
  }
);

// access-shared-mailbox needs an address, and a dry run on the signed-in
// mailbox keeps its preview when the recipient check fails (#432).
test.each(
  cases.filter((c) => c.tool !== 'access-shared-mailbox' && !c.args.dryRun)
)(
  '$label: without `sharedMailbox` nothing points at one',
  async ({ tool, args }) => {
    failWith('ErrorInvalidUser');
    const text = await run(tool, args);
    expect(text).not.toContain('the spelling of `sharedMailbox`');
  }
);

describe('shared mailbox permissions (#564)', () => {
  const denied = Object.assign(new Error('private detail'), { status: 403 });
  const refuseChanges = (_, method, path) => {
    if (method !== 'GET') return Promise.reject(denied);
    if (path.endsWith('/mailFolders')) return Promise.resolve({ value: [] });
    return Promise.resolve({
      id: path.split('/').pop(),
      displayName: 'Projects',
      flag: { flagStatus: 'flagged' },
      categories: [],
    });
  };

  test.each([
    'mark-read',
    'mark-unread',
    'flag several',
    'unflag',
    'complete',
    'categorise several',
    'add a category',
    'folders create',
    'folders move to a folder ID',
    'folders delete by ID',
  ])('%s gives the write scope and setting', async (label) => {
    const [tool, args] = CASES[label];
    graphApi.callGraphAPI.mockImplementation(refuseChanges);
    const text = await run(tool, { ...args, sharedMailbox: TYPO });
    expect(
      graphApi.callGraphAPI.mock.calls.some(([, method]) => method !== 'GET')
    ).toBe(true);
    expect(text).toContain('Mail.ReadWrite.Shared');
    expect(text).toContain('OUTLOOK_SHARED_MAILBOX');
    expect(text).toContain('force=true');
    expect(text).not.toMatch(/Mail\.Read\.Shared|private detail/);
  });

  test('a partial batch still gives write advice', async () => {
    graphApi.callGraphAPI
      .mockResolvedValueOnce({})
      .mockImplementation(refuseChanges);
    const result = await call({
      method: 'tools/call',
      params: {
        name: 'update-email',
        arguments: { action: 'flag', ids: [ID, 'AAMkB='], sharedMailbox: TYPO },
      },
      id: 1,
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Mail.ReadWrite.Shared');
  });

  test('a read still gives the read scope', async () => {
    graphApi.callGraphAPI.mockRejectedValue(denied);
    const text = await run('read-email', { id: ID, sharedMailbox: TYPO });
    expect(text).toContain('Mail.Read.Shared');
    expect(text).not.toContain('Mail.ReadWrite.Shared');
  });
});

test('a refused shared change on retry keeps both checks (#564)', async () => {
  graphApi.callGraphAPI.mockRejectedValue(
    Object.assign(new Error('refused'), { status: 403, afterServerError: true })
  );
  const text = await run('update-email', {
    action: 'mark-unread',
    id: ID,
    sharedMailbox: TYPO,
  });
  expect(text).toContain('may have worked');
  expect(text).toContain('Mail.ReadWrite.Shared');
});

test('a 403 after an uncertain category change names the write scope (#564)', async () => {
  graphApi.callGraphAPIBatch.mockResolvedValueOnce([
    {
      error: Object.assign(new Error('conflict'), { status: 412 }),
      unconfirmed: true,
    },
  ]);
  graphApi.callGraphAPI.mockRejectedValueOnce(
    Object.assign(new Error('private detail'), { status: 403 })
  );
  const text = await run('apply-category', {
    action: 'set',
    messageId: ID,
    categories: ['Red'],
    sharedMailbox: TYPO,
  });
  expect(text).toContain('may or may not have been made');
  expect(text).toContain('Mail.ReadWrite.Shared');
  expect(text).not.toContain('private detail');
});

test.each([undefined, TYPO])(
  'unknown delta object ID with sharedMailbox=%s (#564)',
  async (sharedMailbox) => {
    failWith('ErrorInvalidUser');
    const text = await run('search-emails', {
      deltaMode: true,
      deltaToken:
        'https://graph.microsoft.com/v1.0/users/object-id/messages/delta?$deltatoken=a',
      sharedMailbox,
    });
    expect(text).toContain('404 ErrorInvalidUser');
    expect(text).toMatch(/Next step: .*new .*sync.*without .*deltaToken/i);
    if (sharedMailbox) expect(text).toMatch(/check .*sharedMailbox/i);
    else expect(text).not.toContain('sharedMailbox');
    expect(text).not.toContain('secret body text');
  }
);

test('a refused delta page names the token mailbox (#564)', async () => {
  graphApi.callGraphAPI.mockRejectedValue(
    Object.assign(new Error('refused'), { status: 403 })
  );
  const text = await run('search-emails', {
    deltaMode: true,
    deltaToken:
      'https://graph.microsoft.com/v1.0/users/object-id/messages/delta?$deltatoken=a',
    sharedMailbox: TYPO,
  });
  expect(text).toContain('object-id');
  expect(text).not.toContain(TYPO);
});
