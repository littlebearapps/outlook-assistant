/**
 * No tool result may show a Microsoft Graph response body (#408).
 *
 * The Graph client's error message is `API call failed with status NNN:
 * <body>` (or `MIME export failed …`), and a body can carry other people's
 * addresses, policy text or anything else Graph chose to say. Every tool and
 * action runs signed in against a Graph that fails every call, once per
 * failure shape; no result (text, `structuredContent` or `_meta`) may contain
 * the body text, and every error must say what to do next.
 */
const BODY = 'secret body text';

/**
 * What the mocked Graph does: the first `failAt` calls (across every client
 * function) succeed with a plausible answer, and every later call fails
 * with `make()`.
 */
const mockPlan = { failAt: 0, make: null, calls: 0 };

/** One answer that satisfies the common success paths well enough. */
const MOCK_OK = {
  flag: { flagStatus: 'flagged' },
  id: 'AAMkAGI2THVSAAA=',
  isDraft: true,
  displayName: 'Inbox',
  parentFolderId: null,
  childFolderCount: 0,
  hasAttachments: true,
  subject: 'Subject',
  receivedDateTime: '2026-01-01T09:00:00Z',
  from: { emailAddress: { address: 'a@example.com', name: 'A' } },
  toRecipients: [{ emailAddress: { address: 'a@example.com' } }],
  ccRecipients: [],
  bccRecipients: [],
  body: { contentType: 'text', content: 'hello' },
  start: { dateTime: '2026-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-01-01T10:00:00', timeZone: 'UTC' },
  attendees: [],
  value: [],
};

jest.mock('../../utils/graph-api', () => {
  const actual = jest.requireActual('../../utils/graph-api');
  const { batchThrough } = require('../helpers/graph-batch');
  const step = (ok) => () => {
    mockPlan.calls += 1;
    if (mockPlan.calls > mockPlan.failAt) {
      return Promise.reject(mockPlan.make());
    }
    return Promise.resolve(ok());
  };
  const callGraphAPI = jest.fn(step(() => ({ ...MOCK_OK })));
  return {
    ...actual,
    callGraphAPI,
    callGraphAPIPaginated: jest.fn(step(() => ({ value: [] }))),
    callGraphAPIBatch: jest.fn(batchThrough(callGraphAPI)),
    callGraphAPIRaw: jest.fn(
      step(() =>
        Buffer.from('Subject: s\r\nMessage-ID: <m@example.com>\r\n\r\nbody')
      )
    ),
  };
});

const graphApi = require('../../utils/graph-api');
const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { takenArgs } = require('../helpers/action-args');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);

/** Graph failures the way `utils/graph-api.js` builds them. */
const graphError = (status, code) => () =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY} from alice@example.com"}}`
    ),
    { status, graphCode: code }
  );

const SHAPES = [
  ['500', graphError(500, 'InternalServerError')],
  ['400', graphError(400, 'ErrorInvalidRequest')],
  ['404', graphError(404, 'ErrorItemNotFound')],
  ['410', graphError(410, 'SyncStateNotFound')],
  [
    'MIME 503 without properties',
    () => new Error(`MIME export failed with status 503: <html>${BODY}</html>`),
  ],
  [
    'network error',
    () =>
      Object.assign(new Error(`Network error during API call: ${BODY}`), {
        code: 'ECONNRESET',
      }),
  ],
  [
    'unparseable 2xx body',
    () =>
      new Error(
        `Error parsing API response: Unexpected token 's', "${BODY}" is not valid JSON`
      ),
  ],
];

/** A plausible value for a schema property, so validation passes. */
function sampleValue(name, schema) {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'boolean') return false;
  if (type === 'number' || type === 'integer') return schema.minimum ?? 1;
  if (type === 'array') {
    return [sampleValue(name, schema.items || { type: 'string' })];
  }
  if (type === 'object') return {};
  if (/mail|recipient|attendee|^to$|^cc$|^bcc$/i.test(name)) {
    return 'a@example.com';
  }
  if (/date|time|start|end|after|before/i.test(name)) {
    return '2026-01-01T09:00:00Z';
  }
  if (/dir|path/i.test(name)) return require('os').tmpdir();
  return 'x';
}

/**
 * Arguments that would contradict each other (the handler refuses the pair
 * before any request), dropped per tool/action so the call reaches Graph.
 */
const DROP = {
  draft: ['comment'], // reply/forward take `comment` or `body`, not both
  'manage-contact': ['folderName'], // `folder` or `folderName`
};

/** Values the generic sample gets wrong for a tool. */
const OVERRIDES = {
  'list-events': { startBefore: '2026-01-02T09:00:00Z' },
  'mailbox-settings': {
    startTime: '09:00',
    endTime: '17:00',
    enabled: true,
    endDateTime: '2026-01-02T09:00:00Z',
  },
  'access-shared-mailbox': { sharedMailbox: 'team@example.com' },
};

function fullArgs(tool, action) {
  const args = {};
  const drop = DROP[tool.name] || [];
  for (const [name, schema] of Object.entries(
    tool.inputSchema?.properties || {}
  )) {
    if (['email', 'sharedMailbox', 'kqlQuery', 'dryRun'].includes(name)) {
      continue;
    }
    if (drop.includes(name)) continue;
    args[name] = sampleValue(name, schema);
  }
  Object.assign(args, OVERRIDES[tool.name]);
  if (action) args.action = action;
  return takenArgs(tool.name, action, args);
}

/**
 * Tool/actions that legitimately never call Graph with these arguments.
 * Every other case must reach the mocked Graph, or the test proves nothing.
 */
const NO_GRAPH = new Set([]);

const ACTIONS = [];
for (const tool of TOOLS) {
  if (tool.name === 'auth') continue; // never calls Graph through the client
  const actions = tool.inputSchema?.properties?.action?.enum || [undefined];
  for (const action of actions) {
    const label = action ? `${tool.name} action=${action}` : tool.name;
    ACTIONS.push([label, tool, action]);
  }
}

const cases = [];
for (const [label, tool, action] of ACTIONS) {
  for (const [shape, make] of SHAPES) {
    cases.push([`${label}, ${shape}`, tool, action, make, 0]);
  }
  // The first (and second) Graph calls succeed and a later one fails: a
  // draft send after its draft check, an export's attachments after the
  // message, a rule create after folder resolution, the rooms fallback.
  for (const failAt of [1, 2]) {
    cases.push([
      `${label}, 500 after ${failAt} good call(s)`,
      tool,
      action,
      graphError(500, 'InternalServerError'),
      failAt,
    ]);
  }
}

const graphFns = () => [
  graphApi.callGraphAPI,
  graphApi.callGraphAPIPaginated,
  graphApi.callGraphAPIBatch,
  graphApi.callGraphAPIRaw,
];

useScratchTmpdir(); // exports with no path given go there

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  mockPlan.calls = 0;
});

const originalSharedMode = config.SHARED_MAILBOX_MODE;

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  config.SHARED_MAILBOX_MODE = originalSharedMode;
});

test.each(cases)(
  '%s shows no Graph body',
  async (label, tool, action, make, failAt) => {
    mockPlan.make = make;
    mockPlan.failAt = failAt;
    // access-shared-mailbox needs the shared-mailbox opt-in to do anything.
    if (tool.name === 'access-shared-mailbox') {
      config.SHARED_MAILBOX_MODE = 'readwrite';
    }
    const result = await call({
      method: 'tools/call',
      params: { name: tool.name, arguments: fullArgs(tool, action) },
      id: 1,
    });
    const all = JSON.stringify(result);
    expect({ label, leaked: all.includes(BODY) }).toEqual({
      label,
      leaked: false,
    });
    expect(all).not.toContain('API call failed');
    expect(all).not.toContain('alice@example.com');

    const reachedGraph = graphFns().some((fn) => fn.mock.calls.length > 0);
    const actionLabel = label.split(',')[0];
    if (failAt === 0) {
      // Not vacuous: the call got as far as Graph.
      expect({ label, reachedGraph }).toEqual({
        label,
        reachedGraph: !NO_GRAPH.has(actionLabel),
      });
    }
    // A failure that came from the mocked Graph says what to do next.
    const graphFailed = mockPlan.calls > failAt;
    if (result.isError && graphFailed) {
      expect({ label, text: result.content[0].text }).toEqual({
        label,
        text: expect.stringContaining('Next step:'),
      });
    }
  }
);

/** Every tool/action whose schema takes `sharedMailbox`. */
const MAILBOX_ACTIONS = ACTIONS.filter(
  ([, tool]) => tool.inputSchema?.properties?.sharedMailbox
);

// fullArgs takes the Message-ID branch. Exercise the other routes too (#543).
const SEARCHES = [
  {},
  { subject: 'x' },
  { query: 'x' },
  { searchExpression: 'subject:x' },
  { searchAllFolders: true },
  { groupByConversation: true },
  { conversationId: 'c' },
  { internetMessageId: '<m@example.com>' },
  { deltaMode: true },
];

const mailboxRoutes = MAILBOX_ACTIONS.flatMap(([label, tool, action]) => {
  const search = tool.name === 'search-emails';
  const modes = search ? SEARCHES : [fullArgs(tool, action)];
  const fields = tool.inputSchema.properties.email
    ? ['sharedMailbox', 'email']
    : ['sharedMailbox'];
  return modes.flatMap((mode) => {
    const args = { ...mode, ...(action && { action }) };
    // Drop the sample address on access-shared-mailbox to test the alias alone.
    delete args.sharedMailbox;
    const route = search ? `${label} ${JSON.stringify(mode)}` : label;
    return fields.map((field) => ({
      label: `${route} by ${field}`,
      name: tool.name,
      field,
      args,
    }));
  });
});

describe('shared mailbox checks before sign-in or refresh (#543)', () => {
  beforeEach(() => {
    // Keep the real expiry check, but never read a token file or renew a token.
    tokenStorage.getValidAccessToken.mockRestore();
    jest.spyOn(tokenStorage, 'getValidAccessToken');
    jest.spyOn(tokenStorage, 'getTokens').mockResolvedValue(null);
    jest.spyOn(tokenStorage, 'refreshAccessToken').mockResolvedValue('token');
    jest.replaceProperty(tokenStorage, 'tokens', null);
    config.SHARED_MAILBOX_MODE = 'off';
  });

  async function refused(name, args, reason) {
    const result = await call({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(reason);
    expect(result.content[0].text).toContain('Next step:');
    expect(tokenStorage.refreshAccessToken).not.toHaveBeenCalled();
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
    for (const fn of graphFns()) expect(fn).not.toHaveBeenCalled();
    return result.content[0].text;
  }

  test.each(mailboxRoutes)(
    '$label gives setup steps',
    async ({ name, field, args }) => {
      const text = await refused(
        name,
        { ...args, [field]: 'team@example.com' },
        /Shared-mailbox support is turned off/
      );
      expect(text).toContain('OUTLOOK_SHARED_MAILBOX=read');
      expect(text).toContain('restart the server');
      expect(text).toContain('auth action=authenticate force=true');
    }
  );

  test.each(mailboxRoutes)(
    '$label checks the address',
    async ({ name, field, args }) => {
      config.SHARED_MAILBOX_MODE = 'send';
      await refused(name, { ...args, [field]: 'team' }, /Invalid mailbox/);
      if (field === 'email') {
        await refused(
          name,
          {
            ...args,
            sharedMailbox: 'team@example.com',
            email: 'a@example.com',
          },
          /name different mailboxes/
        );
      }
    }
  );

  test.each(mailboxRoutes)(
    '$label skips refresh',
    async ({ name, field, args }) => {
      tokenStorage.tokens = { refresh_token: 'expired-session' };
      await refused(
        name,
        { ...args, [field]: 'team@example.com' },
        /Shared-mailbox support is turned off/
      );
    }
  );

  test.each([
    { action: 'create', name: 'New' },
    { action: 'move', emailIds: 'm', targetFolder: 'Projects' },
    { action: 'delete', folderId: 'f' },
  ])('read mode refuses folders $action', async (args) => {
    config.SHARED_MAILBOX_MODE = 'read';
    await refused(
      'folders',
      { ...args, email: 'team@example.com' },
      /Changing a shared mailbox is turned off/
    );
  });

  test.each([
    ['search-emails', {}],
    ['search-emails', { query: 'x' }],
    ['folders', { action: 'list' }],
  ])('%s %j still needs sign-in for your own mailbox', async (name, args) => {
    const result = await call({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('shared-mailbox refusals are shown, not swallowed (#338, #408)', () => {
  beforeEach(() => {
    mockPlan.make = graphError(500, 'InternalServerError');
    mockPlan.failAt = 0;
  });

  test('covers the mailbox-taking tools', () => {
    expect(MAILBOX_ACTIONS.length).toBeGreaterThanOrEqual(15);
    // The five the v3.14.3 live test (F5) saw without a next step.
    const names = new Set(MAILBOX_ACTIONS.map(([, tool]) => tool.name));
    for (const name of [
      'read-email',
      'attachments',
      'update-email',
      'export',
      'access-shared-mailbox',
    ]) {
      expect(names).toContain(name);
    }
  });

  test.each(MAILBOX_ACTIONS)(
    '%s with the opt-in off returns the setup guidance',
    async (label, tool, action) => {
      config.SHARED_MAILBOX_MODE = 'off';
      const args = {
        ...fullArgs(tool, action),
        sharedMailbox: 'team@example.com',
      };
      const result = await call({
        method: 'tools/call',
        params: { name: tool.name, arguments: args },
        id: 1,
      });
      const text = result.content[0].text;
      expect({ label, isError: result.isError }).toEqual({
        label,
        isError: true,
      });
      expect({ label, text }).toEqual({
        label,
        text: expect.stringContaining('Shared-mailbox support is turned off'),
      });
      // Every tool gives the same next step, not the generic thrown path
      // (v3.14.3 live test F5).
      expect({ label, text }).toEqual({
        label,
        text: expect.stringContaining(
          'Next step: Ask the user to enable it as described; do not retry the call'
        ),
      });
      expect(text).not.toContain('Error processing tool call');
      expect(text).not.toContain('wait a minute');
      expect(graphFns().some((fn) => fn.mock.calls.length > 0)).toBe(false);
    }
  );

  test.each(MAILBOX_ACTIONS)(
    '%s with an invalid mailbox says so',
    async (label, tool, action) => {
      config.SHARED_MAILBOX_MODE = 'readwrite';
      const args = {
        ...fullArgs(tool, action),
        sharedMailbox: 'not-an-address',
      };
      const result = await call({
        method: 'tools/call',
        params: { name: tool.name, arguments: args },
        id: 1,
      });
      const text = result.content[0].text;
      expect({ label, isError: result.isError }).toEqual({
        label,
        isError: true,
      });
      expect({ label, text }).toEqual({
        label,
        text: expect.stringContaining('Invalid mailbox "not-an-address"'),
      });
      expect({ label, text }).toEqual({
        label,
        text: expect.stringContaining('Next step:'),
      });
      expect(text).not.toContain('Error processing tool call');
      expect(text).not.toContain('wait a minute');
    }
  );
});

test('a Graph failure that escapes its handler shows status and code only', async () => {
  const thrower = createRequestHandler([
    {
      name: 'search-emails',
      inputSchema: { type: 'object', properties: {} },
      handler: () => Promise.reject(graphError(502, 'BadGateway')()),
    },
  ]);

  const result = await thrower({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: {} },
    id: 1,
  });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(
    'Error processing tool call (502 BadGateway).'
  );
});
