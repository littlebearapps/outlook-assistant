/**
 * A null argument means "left out", for every tool and at any depth (#494).
 *
 * Some clients send null for each optional argument they don't use. Handlers
 * took some of those as a value: `attendees: null` removed everyone from a
 * meeting. The generic test calls every tool and action with every other
 * parameter null and expects exactly the call that leaves them out.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
  callGraphAPIBatch: jest.fn(),
  callGraphAPIRaw: jest.fn(),
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const graph = require('../../utils/graph-api');
const { batchThrough } = require('../helpers/graph-batch');

const dispatch = createRequestHandler(TOOLS);

async function run(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

const EVENT = {
  id: 'E1',
  type: 'singleInstance',
  subject: 'Standup',
  isOnlineMeeting: false,
  start: { dateTime: '2026-03-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-03-01T10:00:00', timeZone: 'UTC' },
  attendees: [],
  categories: [],
};
const ROOMS = {
  value: [
    { displayName: 'Attic', emailAddress: 'attic@x.com', floorNumber: 3 },
  ],
};

let signIn;
let tmpDir;
beforeEach(() => {
  jest.useFakeTimers({
    now: Date.UTC(2026, 0, 1),
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'],
  });
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  graph.callGraphAPI.mockImplementation((_token, method, endpoint) =>
    Promise.resolve(
      method === 'GET' && /\/(mailFolders|childFolders)$/.test(endpoint)
        ? { value: [] }
        : EVENT
    )
  );
  graph.callGraphAPIPaginated.mockResolvedValue({ value: [] });
  graph.callGraphAPIBatch.mockImplementation(batchThrough(graph.callGraphAPI));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-null-args-'));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const writes = () =>
  graph.callGraphAPI.mock.calls
    .filter(([, method]) => method !== 'GET')
    .map(([, method, , body]) => [method, body]);

const UPDATE = { action: 'update', eventId: 'E1', subject: 'New' };

describe('manage-event update', () => {
  test.each([
    [{ attendees: null }],
    [{ categories: null }],
    [{ start: null, end: null }],
    [{ start: { dateTime: null, timeZone: null } }],
    [{ start: '{"dateTime":null}' }],
    [{ location: null, reminderMinutesBeforeStart: null, showAs: null }],
  ])('%j changes nothing else', async (nulls) => {
    const { isError } = await run('manage-event', { ...UPDATE, ...nulls });
    expect(isError).toBeUndefined();
    expect(writes()).toEqual([['PATCH', { subject: 'New' }]]);
  });

  test('an empty list still clears', async () => {
    await run('manage-event', { ...UPDATE, attendees: [], categories: [] });
    expect(writes()).toEqual([
      ['PATCH', { subject: 'New', attendees: [], categories: [] }],
    ]);
  });

  test('a time zone without a time is still refused', async () => {
    const start = { dateTime: null, timeZone: 'UTC' };
    const { text, isError } = await run('manage-event', { ...UPDATE, start });
    expect(isError).toBe(true);
    expect(text).toMatch(/start\.dateTime is missing/);
    expect(signIn).not.toHaveBeenCalled();
  });

  test('a null list item is still refused', async () => {
    for (const attendees of [[null], [{ email: null }]]) {
      const { text } = await run('manage-event', { ...UPDATE, attendees });
      expect(text).toMatch(/Invalid arguments.*\n.*attendees\[0\]/);
    }
    expect(signIn).not.toHaveBeenCalled();
  });
});

describe('manage-contact update: null keeps a field, an empty value clears it', () => {
  const TEXT = {
    firstName: 'givenName',
    lastName: 'surname',
    mobilePhone: 'mobilePhone',
    companyName: 'companyName',
    jobTitle: 'jobTitle',
    notes: 'personalNotes',
  };
  const update = (fields) =>
    run('manage-contact', { action: 'update', id: 'C1', ...fields });

  test.each([...Object.keys(TEXT), 'emails'])(
    '%s: null alone is refused, saying how to clear it',
    async (field) => {
      const { text, isError } = await update({ [field]: null });
      expect(isError).toBe(true);
      expect(text).toMatch(/\n\nNext step: .*To clear/s);
      expect(text).toContain(field);
      expect(text).toMatch(/pass `""`.*`emails`, pass `\[\]`/s);
      expect(signIn).not.toHaveBeenCalled();
    }
  );

  test('an empty value is sent', async () => {
    graph.callGraphAPI.mockResolvedValue({ id: 'C1' });
    const blank = Object.keys(TEXT).map((field) => [field, '']);
    await update({ ...Object.fromEntries(blank), emails: [] });
    expect(graph.callGraphAPI.mock.calls[0][3]).toEqual({
      ...Object.fromEntries(Object.values(TEXT).map((field) => [field, ''])),
      emailAddresses: [],
    });
  });

  test('the parameter descriptions say so', () => {
    const { properties } = TOOLS.find(
      (t) => t.name === 'manage-contact'
    ).inputSchema;
    for (const field of Object.keys(TEXT)) {
      expect(properties[field].description).toMatch(
        /On update, "" clears it\./
      );
    }
    expect(properties.emails.description).toMatch(
      /On update, \[\] clears them\./
    );
  });
});

test('scope: null does not confirm a change to a whole series', async () => {
  graph.callGraphAPI.mockResolvedValue({ ...EVENT, type: 'seriesMaster' });
  for (const action of ['update', 'decline', 'cancel', 'delete']) {
    const { text } = await run('manage-event', {
      action,
      eventId: 'E1',
      ...(action === 'update' && { subject: 'New' }),
      scope: null,
    });
    expect(text).toMatch(/whole recurring series.*Nothing was changed/);
  }
  expect(writes()).toEqual([]);
});

test('bodyFormat: null has the format guessed', async () => {
  const body = 'a < b\nc';
  await run('manage-event', { ...UPDATE, body, bodyFormat: null });
  expect(writes()[0][1].body.content).toBe('a &lt; b<br>c');
  await run('manage-event', { ...UPDATE, body: null, bodyFormat: null });
  expect(writes()[1][1]).toEqual({ subject: 'New' });
});

test('a searchQuery holding only nulls is no search', async () => {
  for (const searchQuery of [
    { from: null, subject: null, maxResults: null },
    '{"from":null}',
  ]) {
    const { text, isError } = await run('export', {
      target: 'messages',
      outputDir: tmpDir,
      searchQuery,
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/No emails to export/);
  }
  expect(signIn).not.toHaveBeenCalled();
});

test('maxSize: null keeps the 1 MB limit', async () => {
  graph.callGraphAPIRaw.mockResolvedValue(
    Buffer.from(`Subject: s\r\n\r\n${'x'.repeat(1024 * 1024 + 10)}`)
  );
  const args = { target: 'mime', id: 'M1' };
  const limited = await run('export', args);
  expect((await run('export', { ...args, maxSize: null })).text).toBe(
    limited.text
  );
  expect(limited.text.length).toBeLessThan(
    (await run('export', { ...args, maxSize: 0 })).text.length
  );
});

test('floor: null filters out no room', async () => {
  graph.callGraphAPIPaginated.mockResolvedValue(ROOMS);
  graph.callGraphAPI.mockResolvedValue(ROOMS);
  const { text } = await run('find-meeting-rooms', { floor: null });
  expect(text).toMatch(/Attic/);
});

test('a new rule is enabled when isEnabled is null', async () => {
  graph.callGraphAPI.mockImplementation((_t, method) =>
    Promise.resolve(method === 'GET' ? { value: [] } : { id: 'R1' })
  );
  await run('manage-rules', {
    action: 'create',
    name: 'New',
    containsSubject: 'x',
    markAsRead: true,
    isEnabled: null,
  });
  expect(writes()[0][1].isEnabled).toBe(true);
});

test('a required argument given as null is missing', async () => {
  const { text, isError } = await run('create-event', {
    subject: 'S',
    start: '{"dateTime":null}',
    end: null,
  });
  expect(isError).toBe(true);
  expect(text).toMatch(/Required parameter 'end' is missing/);
  const nested = await run('create-event', {
    subject: 'S',
    start: '{"dateTime":null}',
    end: '2026-03-01T10:00:00',
  });
  expect(nested.text).toMatch(/Required parameter 'start' is missing/);
  expect(signIn).not.toHaveBeenCalled();
});

test('read-only mode reads a null action as the default one', async () => {
  const before = config.READ_ONLY;
  config.READ_ONLY = true;
  try {
    const { isError } = await run('folders', { action: null });
    expect(isError).toBeUndefined();
    const refused = await run('apply-category', {
      action: null,
      messageId: 'M1',
      categories: ['Work'],
    });
    expect(refused.text).toMatch(/read-only mode.*action=set/);
  } finally {
    config.READ_ONLY = before;
  }
});

/** Every tool with each of its actions (or export targets). */
const CALLS = TOOLS.filter((t) => t.name !== 'auth').flatMap((tool) => {
  const { properties } = tool.inputSchema;
  const mode = ['action', 'target'].find((k) => properties[k]);
  return (mode ? properties[mode].enum : [undefined]).map((value) => [
    `${tool.name} ${value ?? ''}`.trim(),
    tool,
    value ? { [mode]: value } : {},
  ]);
});

/** Values that get a call past the required parameters. */
const VALUES = {
  start: '2026-03-01T09:00:00',
  end: '2026-03-01T10:00:00',
  to: 'a@x.com',
  recipients: ['a@x.com'],
  emailAddress: 'a@x.com',
  categories: ['Work'],
  ids: ['A'],
  emailIds: 'A',
  enabled: true,
  sequence: 2,
  markAsRead: true,
  dueDateTime: '2026-03-01T09:00:00',
};
const NEEDED =
  /^(id|eventId|messageId|attachmentId|conversationId|ruleId|folderId|targetFolder|name|displayName|subject|body|start|end|to|recipients|emailAddress|categories|query|containsSubject|markAsRead|enabled|sequence|emailIds)$/;

describe('every parameter given as null is the same as left out', () => {
  test.each(CALLS)('%s', async (_label, tool, mode) => {
    const { properties } = tool.inputSchema;
    for (const needed of [true, false]) {
      const args = { ...mode };
      for (const name of Object.keys(properties)) {
        if (needed && NEEDED.test(name) && !(name in args)) {
          const isList = properties[name].type === 'array';
          args[name] = VALUES[name] ?? (isList ? ['A'] : 'A');
          if (isList && !Array.isArray(args[name])) args[name] = ['A'];
        }
      }
      const nulls = Object.fromEntries(
        Object.keys(properties)
          .filter((name) => !(name in args))
          .map((name) => [name, null])
      );
      const calls = () => {
        const made = Object.values(graph)
          .filter((f) => jest.isMockFunction(f))
          .map((f) => f.mock.calls);
        // create-event sends a fresh transactionId on every call.
        return JSON.stringify(made).replace(/"transactionId":"[^"]*"/g, '');
      };

      // A fresh temp folder for each run, so exported files get equal names.
      const compare = async (given) => {
        jest.clearAllMocks();
        const dir = fs.mkdtempSync(path.join(tmpDir, 'run-'));
        jest.spyOn(os, 'tmpdir').mockReturnValue(dir);
        const { text } = await run(tool.name, given);
        const same = text
          .replaceAll(dir, 'TMP')
          .replace(/outlook-assistant-[0-9a-f]{12}/g, 'PRIVATE');
        return { text: same, calls: calls() };
      };

      expect(await compare({ ...args, ...nulls })).toEqual(await compare(args));
    }
  });
});
