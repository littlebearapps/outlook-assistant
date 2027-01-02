/** A JSON list can be the text the caller means (#545). */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
  callGraphAPIBatch: jest.fn(),
  callGraphAPIRaw: jest.fn(),
}));

const { tokenStorage } = require('../../auth');
const { TOOLS } = require('../../tools');
const { createRequestHandler } = require('../../request-handler');
const graph = require('../../utils/graph-api');
const { run } = require('../helpers/received-text');

const SEND = { to: 'a@example.com', subject: 'S', body: 'B' };
const YEAR = '[2026]';
const WORDS = '["alpha","beta"]';

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  graph.callGraphAPI.mockImplementation((_token, method, _path, body) =>
    Promise.resolve(method === 'GET' ? { value: [] } : { id: 'made', ...body })
  );
  graph.callGraphAPIPaginated.mockResolvedValue({ value: [] });
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['send-email', { ...SEND, subject: YEAR }, { message: { subject: YEAR } }],
  [
    'send-email',
    { ...SEND, body: '[1,2,3]' },
    { message: { body: { content: '[1,2,3]' } } },
  ],
  [
    'send-email',
    { ...SEND, body: WORDS },
    { message: { body: { content: WORDS } } },
  ],
  ['draft', { action: 'create', subject: YEAR }, { subject: YEAR }],
  ['draft', { action: 'reply', id: 'm', comment: WORDS }, { comment: WORDS }],
  [
    'create-event',
    { subject: YEAR, start: '2026-03-01T09:00', end: '2026-03-01T10:00' },
    { subject: YEAR },
  ],
  ['folders', { action: 'create', name: YEAR }, { displayName: YEAR }],
  [
    'manage-rules',
    { action: 'create', name: 'R', containsSubject: YEAR, markAsRead: true },
    { conditions: { subjectContains: [YEAR] } },
  ],
])('%s passes the text to Graph in %j', async (tool, args, expected) => {
  const result = await run(tool, args);
  expect(result.isError).toBe(false);
  const post = graph.callGraphAPI.mock.calls.find(
    ([, method]) => method === 'POST'
  );
  expect(post[3]).toMatchObject(expected);
});

test.each([
  ['query', '[123]'],
  ['query', '["urgent"]'],
  ['subject', '[123]'],
  ['to', WORDS],
])('search-emails %s searches for %s', async (field, value) => {
  const result = await run('search-emails', {
    [field]: value,
    searchAllFolders: true,
  });
  expect(result.isError).toBe(false);
  const params = graph.callGraphAPIPaginated.mock.calls[0][3];
  if (field === 'query') {
    expect(JSON.parse(params.$search)).toBe(value);
  } else {
    expect(params.$filter).toContain(value);
  }
});

test('folder stats resolves a name that looks like a list', async () => {
  const folder = { id: 'f', displayName: YEAR, childFolderCount: 0 };
  graph.callGraphAPI
    .mockResolvedValueOnce({ value: [folder] })
    .mockResolvedValue(folder);
  const result = await run('folders', { action: 'stats', folder: YEAR });
  expect(result.isError).toBe(false);
  expect(graph.callGraphAPI.mock.calls.at(-1)[2]).toBe('me/mailFolders/f');
});

test.each([
  ['dryRun', { value: null }],
  ['dryRun', {}],
  ['dryRun', { value: true }],
  ['sharedMailbox', { address: null }],
  ['cc', { nested: { value: null } }],
  ['body', { value: 'text' }],
  ['subject', ['real array']],
])('send-email refuses %s set to %j before sign-in', async (field, value) => {
  const { text, isError } = await run('send-email', {
    ...SEND,
    [field]: value,
  });
  expect(isError).toBe(true);
  expect(text).toContain(field);
  if (Array.isArray(value)) {
    expect(text).toContain('expected string, got array');
  }
  expect(text).toContain('Next step:');
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(graph.callGraphAPI).not.toHaveBeenCalled();
});

test.each([
  { start: { dateTime: '2026-03-01T09:00', timeZone: { value: null } } },
  { attendees: [{ email: 'a@example.com', type: { value: null } }] },
])('an object in a nested text field is refused (%j)', async (values) => {
  const { isError, text } = await run('create-event', {
    subject: 'S',
    start: '2026-03-01T09:00',
    end: '2026-03-01T10:00',
    ...values,
  });
  expect(isError).toBe(true);
  expect(text).toMatch(/start\.timeZone|attendees\[0\]\.type/);
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
});

// Every string in tools/list, including union branches and list items, must
// have a decision. A real array parameter can still arrive as JSON text.
const STRICT = {
  'send-email': 'to cc bcc',
  draft: 'to cc bcc',
  folders: 'emailIds',
  'get-mail-tips': 'tipTypes',
  'manage-rules':
    'fromAddresses sentToAddresses forwardTo redirectTo exceptFromAddresses',
};
const KEYWORDS = {
  'manage-rules':
    'containsSubject bodyContains bodyOrSubjectContains senderContains recipientContains assignCategories exceptSubjectContains exceptSenderContains exceptBodyContains',
};
const TIMES =
  'start start.dateTime start.timeZone end end.dateTime end.timeZone attendees[] attendees[].email attendees[].type';
const TEXT = {
  auth: 'action method clientId',
  'list-events': 'startAfter startBefore subject',
  'create-event': `subject ${TIMES} body bodyFormat`,
  'manage-event': `action eventId id scope comment subject ${TIMES} body bodyFormat location sensitivity showAs importance categories[]`,
  'search-emails':
    'internetMessageId conversationId query searchExpression kqlQuery folder sharedMailbox email from to subject receivedAfter receivedBefore outputVerbosity deltaToken',
  'read-email': 'id sharedMailbox email outputVerbosity',
  'send-email': 'subject body bodyFormat importance sharedMailbox',
  draft: 'action id subject body bodyFormat importance comment sharedMailbox',
  'update-email':
    'action id ids[] dueDateTime startDateTime sharedMailbox email',
  attachments:
    'action messageId attachmentId sharedMailbox email outputDir savePath',
  export:
    'target id format savePath emailIds[] searchQuery.folder searchQuery.from searchQuery.subject searchQuery.receivedAfter searchQuery.receivedBefore query outputDir conversationId order sharedMailbox email',
  'get-mail-tips': 'recipients[] recipients',
  folders:
    'action sharedMailbox email name parentFolder parentFolderId targetFolder targetFolderId sourceFolder folder outputVerbosity folderId folderName',
  'manage-rules':
    'action name displayName importance sensitivity moveToFolder copyToFolder markImportance ruleName ruleId',
  'manage-contact':
    'action folder folderName outputVerbosity query id displayName firstName lastName email emails[] mobilePhone companyName jobTitle notes',
  'search-people': 'query',
  'manage-category': 'action outputVerbosity displayName color id categoryId',
  'apply-category':
    'messageId messageIds[] categories[] action sharedMailbox email',
  'manage-focused-inbox': 'action outputVerbosity emailAddress name classifyAs',
  'mailbox-settings':
    'action section startDateTime endDateTime internalReplyMessage externalReplyMessage externalAudience startTime endTime daysOfWeek[] timeZone',
  'access-shared-mailbox':
    'sharedMailbox email folder folderId outputVerbosity',
  'find-meeting-rooms': 'query building outputVerbosity',
};

function strings(schema, path) {
  if (schema.type === 'string') return [path];
  if (schema.oneOf) return schema.oneOf.flatMap((s) => strings(s, path));
  if (schema.items) return strings(schema.items, `${path}[]`);
  return Object.entries(schema.properties || {}).flatMap(([key, child]) =>
    strings(child, `${path}.${key}`)
  );
}

const fields = (group) =>
  Object.entries(group).flatMap(([tool, names]) =>
    names.split(' ').map((field) => [tool, field])
  );

test('every published string is classified exactly once', async () => {
  const { tools } = await createRequestHandler(TOOLS)({ method: 'tools/list' });
  const published = tools.flatMap((t) => strings(t.inputSchema, t.name));
  const classified = [STRICT, KEYWORDS, TEXT]
    .flatMap(fields)
    .map((pair) => pair.join('.'));
  expect(classified.sort()).toEqual(published.sort());
});

test.each(fields(STRICT))(
  '%s.%s refuses every encoded list',
  async (tool, field) => {
    for (const list of ['[]', YEAR, '["a","b"]']) {
      const { text, isError } = await run(tool, { [field]: list });
      expect(isError).toBe(true);
      expect(text).toContain(
        `${field}: expected comma-separated string, got JSON-encoded array — pass`
      );
      if (list.includes('"a"')) {
        expect(text).toContain('"a,b" instead of ["a","b"]');
      }
    }
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  }
);

test.each(fields(KEYWORDS))(
  '%s.%s refuses a list containing text',
  async (tool, field) => {
    for (const list of ['["invoice"]', '[2026,"invoice"]']) {
      const { text } = await run(tool, { [field]: list });
      expect(text).toContain(
        `${field}: expected comma-separated string, got JSON-encoded array`
      );
    }
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  }
);

// Other checks (required parameters, enums, dates) still apply. Stop at
// the handler so probing every field cannot run a tool such as auth.
test('only comma-separated lists get the encoded-list warning', async () => {
  const handler = () => ({ content: [{ type: 'text', text: 'ok' }] });
  const dispatch = createRequestHandler(TOOLS.map((t) => ({ ...t, handler })));
  const warned = [];
  for (const [group, value] of [
    [TEXT, WORDS],
    [KEYWORDS, YEAR],
    [KEYWORDS, '[]'],
  ]) {
    for (const [name, path] of fields(group)) {
      const args = path
        .split('.')
        .reduceRight(
          (child, key) =>
            key.endsWith('[]')
              ? { [key.slice(0, -2)]: [child] }
              : { [key]: child },
          value
        );
      const result = await dispatch({
        method: 'tools/call',
        params: { name, arguments: args },
      });
      if (result.content[0].text.includes('JSON-encoded array')) {
        warned.push(`${name}.${path} = ${value}`);
      }
    }
  }
  expect(warned).toEqual([]);
});
