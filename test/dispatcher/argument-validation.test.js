/**
 * Arguments are checked against the published schemas before sign-in (#288).
 *
 * `schema-coerce` never looked inside nested values: an unknown
 * `searchQuery` key was dropped (a wider export), a malformed `start`
 * reached Graph, and ranges and formats weren't checked at all. Every
 * refusal here must name the field, give a next step and come before
 * sign-in. Everything a client could pass before and that did the right
 * thing must still get through.
 */
const { expectLinear } = require('../helpers/linear-time');

jest.mock('../../utils/graph-api', () => {
  const actual = jest.requireActual('../../utils/graph-api');
  return {
    ...actual,
    callGraphAPI: jest.fn(),
    callGraphAPIPaginated: jest.fn(),
    callGraphAPIBatch: jest.fn(),
    callGraphAPIRaw: jest.fn(),
  };
});

const os = require('os');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const graph = require('../../utils/graph-api');

const dispatch = createRequestHandler(TOOLS);

async function run(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

const graphCalls = () =>
  Object.values(graph)
    .filter((f) => jest.isMockFunction(f))
    .flatMap((f) => f.mock.calls);

let signIn;
const saved = config.SHARED_MAILBOX_MODE;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  // Signed out: a call that passes validation stops at sign-in.
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue(null);
  config.SHARED_MAILBOX_MODE = 'readwrite';
});
afterEach(() => {
  jest.restoreAllMocks();
  config.SHARED_MAILBOX_MODE = saved;
});

const EVENT = {
  subject: 'S',
  start: '2026-03-01T09:00',
  end: '2026-03-01T10:00',
};
const UPDATE = { action: 'update', eventId: 'E1' };
const SAVED = { id: 'E1', type: 'singleInstance' }; // Graph's answer
const BATCH = { target: 'messages', outputDir: os.tmpdir() };

describe('refused before sign-in, naming the field', () => {
  test.each([
    [
      'an unknown nested key',
      'export',
      { ...BATCH, searchQuery: { from: 'a@example.com', bogus: 1 } },
      /searchQuery: unknown field 'bogus'.*folder, from, subject/,
    ],
    [
      'a nested value of the wrong type',
      'export',
      { ...BATCH, searchQuery: { from: { address: 'a@example.com' } } },
      /searchQuery\.from: expected string, got object/,
    ],
    [
      'an object without its required field',
      'manage-event',
      { ...UPDATE, start: { foo: 1 } },
      /start\.dateTime is missing/,
    ],
    [
      'a list where text or an object belongs',
      'manage-event',
      { ...UPDATE, start: ['2026-03-01T09:00'] },
      /start: expected string or \{dateTime, timeZone\}, got array/,
    ],
    [
      'text that is no date',
      'create-event',
      { ...EVENT, start: 'tomorrow at 9' },
      /start: expected an ISO 8601 date-time/,
    ],
    [
      'a date that is not on the calendar',
      'create-event',
      { ...EVENT, end: '2026-02-30T10:00:00' },
      /end: expected an ISO 8601 date-time/,
    ],
    [
      'a nested date-time that is no date',
      'manage-event',
      { ...UPDATE, start: { dateTime: 'soon', timeZone: 'UTC' } },
      /start\.dateTime: expected an ISO 8601 date-time/,
    ],
    [
      'an unknown attendee type',
      'create-event',
      { ...EVENT, attendees: ['a@x.com', { email: 'b@x.com', type: 'chair' }] },
      /attendees\[1\]\.type: 'chair' is not one of 'required', 'optional', 'resource'/,
    ],
    [
      'an attendee without an address',
      'create-event',
      { ...EVENT, attendees: ['a@x.com', { type: 'optional' }] },
      /attendees\[1\]\.email is missing/,
    ],
    [
      'an attendee that is no address',
      'create-event',
      { ...EVENT, attendees: ['a@x.com', { email: 'Bob' }] },
      /attendees\[1\]\.email: expected one email address/,
    ],
    [
      'two addresses in one attendee',
      'manage-event',
      { ...UPDATE, attendees: ['a@x.com, b@x.com'] },
      /attendees\[0\]: expected one email address/,
    ],
    [
      'a list-events date without a zone',
      'list-events',
      { startAfter: '2026-03-01T09:00:00' },
      /startAfter: expected an ISO 8601 date-time with/,
    ],
    [
      'recipients that are neither text nor a list',
      'get-mail-tips',
      { recipients: { a: 1 } },
      /recipients: expected array or string, got object/,
    ],
    [
      'an empty item in an ID list',
      'update-email',
      { action: 'flag', ids: ['A', null] },
      /ids\[1\]: expected string, got null/,
    ],
    [
      'false in an ID list',
      'update-email',
      { action: 'flag', ids: [false] },
      /ids\[0\]: expected string, got boolean/,
    ],
    [
      'an object where text belongs',
      'send-email',
      { to: 'a@x.com', subject: 'S', body: { content: 'x' } },
      /body: expected string, got object/,
    ],
    [
      'a boolean where text belongs',
      'manage-event',
      { action: 'cancel', eventId: 'E1', comment: true },
      /comment: expected string, got boolean/,
    ],
    [
      'a focused-inbox sender that is no address',
      'manage-focused-inbox',
      { action: 'set', emailAddress: 'Bob' },
      /emailAddress: expected one email address/,
    ],
    [
      'an unknown scope',
      'manage-event',
      { ...UPDATE, subject: 'S', scope: 'all' },
      /'scope': value 'all' not in allowed values \['series'\]/,
    ],
    [
      'an unknown body format',
      'draft',
      { action: 'reply', id: 'M1', comment: 'Hi', bodyFormat: 'markdown' },
      /'bodyFormat': value 'markdown' not in allowed values/,
    ],
    [
      'a shared mailbox that is no text',
      'send-email',
      { to: 'a@x.com', subject: 'S', body: 'b', sharedMailbox: { a: 1 } },
      /sharedMailbox: expected string, got object/,
    ],
    [
      'a batch export with nothing to export',
      'export',
      { ...BATCH },
      /No emails to export/,
    ],
  ])('%s', async (_what, name, args, message) => {
    const result = await run(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    expect(result.text).toMatch(/\n\nNext step: /);
    expect(signIn).not.toHaveBeenCalled();
    expect(graphCalls()).toEqual([]);
  });

  test('names what flag, unflag and complete take', async () => {
    for (const action of ['flag', 'unflag', 'complete']) {
      const { text } = await run('update-email', { action });
      expect(text).toMatch(/`id` or `ids`/);
      expect(text).not.toMatch(/messageId/);
    }
  });
});

describe.each([
  ['create-event', EVENT, 'POST'],
  ['manage-event', UPDATE, 'PATCH'],
])('%s checks event details before sign-in (#571)', (name, base, method) => {
  beforeEach(() => {
    signIn.mockResolvedValue('token');
    graph.callGraphAPI.mockReset().mockResolvedValue(SAVED);
  });
  afterEach(() => {
    graph.callGraphAPI.mockReset();
  });

  test.each([
    ['start.dateTime', { start: { dateTime: '' } }],
    ['end.dateTime', { end: { dateTime: '  ', timeZone: 'UTC' } }],
    ['start', { start: '' }],
    ['end', { end: '  ' }],
    ['start', { start: '2027-01-01T09:00:77' }],
    ['start', { start: '2027-01-01T10:12zzz' }],
    ['start', { start: 'February 30, 2027 09:00' }],
    ['start', { start: '20260301T090000Z' }],
    ['end', { end: '2027-03-01T24:00' }],
    ['attendees[0]', { attendees: ['a@example.com b@example.com'] }],
    ['attendees[0]', { attendees: ['a@b@example.com'] }],
    ['attendees[0]', { attendees: [' '] }],
    ['attendees[0].email', { attendees: [{ email: '' }] }],
    ['attendees[0].email', { attendees: [{ email: 'Sam <sam@example.com>' }] }],
  ])('names %s for %j', async (field, input) => {
    for (const dryRun of [true, false]) {
      const result = await run(name, { ...base, ...input, dryRun });
      expect(result.text).not.toContain('[object Object]');
      expect(result.text).toContain(field);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('Next step:');
      expect(signIn).not.toHaveBeenCalled();
      expect(graphCalls()).toEqual([]);
    }
  });

  test.each([
    '2027-03-01',
    '2027-03-01T09:00',
    '2027-03-01 09:00',
    '1 March 2027 9:00 am',
    '9:00 AM March 1, 2027',
    '3/1/2027, 9:00:00 AM',
    '2027-03-01T09:00+1',
  ])('previews and sends %s unchanged', async (start) => {
    const end = { dateTime: '2027-03-01T10:00', timeZone: 'UTC' };
    const args = { ...base, start, end };
    const preview = await run(name, { ...args, dryRun: true });
    expect(preview.isError).not.toBe(true);
    expect(preview.text).not.toContain('[object Object]');
    expect(graphCalls().every((call) => call[1] === 'GET')).toBe(true);
    expect((await run(name, args)).isError).not.toBe(true);
    const write = graphCalls().find((call) => call[1] === method);
    expect(write[3]).toMatchObject({
      start: { dateTime: start, timeZone: config.DEFAULT_TIMEZONE },
      end,
    });
  });
});

describe('create-event preview time zones (#571)', () => {
  const zone = 'Australia/Melbourne';

  test.each([
    ['2027-03-01T09:00 Z', null],
    ['2027-03-01T09:00 +10:00', null],
    ['2027-03-01T09:00+10', null],
    ['2027-03-01T09:00+1', null],
    ['2027-03-01T09:00:00 +1000', null],
    ['2027-03-01t09:00z', '8:00 pm'],
    ['2027-03-01T09:00+1000', '10:00 am'],
    ['2027-03-01T09:00-0330', '11:30 pm'],
    ['2027-03-01T09:00:00-00:00', '8:00 pm'],
    ['2027-03-01T09:00+14:00', '6:00 am'],
    ['2027-03-01 09:00 +1000', '10:00 am'],
    ['2027-03-01 09:00 Z', '8:00 pm'],
    ['2027-03-01 09:00 GMT+10:00', '10:00 am'],
    ['2027-03-01 07:00 GMT-0500', '11:00 pm'],
    ['March 1, 2027 09:00:00 GMT+1000', '10:00 am'],
    ['2027-03-01 09:00 GMT +10', '10:00 am'],
    ['2027-03-01+10:00', null],
    ['1 March 2027 GMT+10:00', '1:00 am'],
    ['09:00 1 March 2027+10:00', '10:00 am'],
    ['2027-03-01 09:00:00 GMT', '8:00 pm'],
    ['Mon, 01 Mar 2027 09:00:00 GMT', '8:00 pm'],
    ['Mon, 01 Mar 2027 09:00:00 +0000', '8:00 pm'],
  ])('labels only a converted instant for %s', async (dateTime, local) => {
    const start = { dateTime, timeZone: zone };
    const end = { dateTime: '2027-03-02', timeZone: 'UTC' };
    const result = await run('create-event', {
      ...EVENT,
      start,
      end,
      dryRun: true,
    });
    const shown = local ? `1 Mar 2027, ${local} GMT+11:00 (${zone})` : dateTime;
    expect(result.text).toContain(`on ${shown} to 2027-03-02 (UTC)`);
    expect(signIn).not.toHaveBeenCalled();
  });

  test.each(['2027-03-01', '09:00 2027-03-01', '01-03-2027', '1-Mar-2027'])(
    'keeps the zone for %s',
    async (dateTime) => {
      const start = { dateTime, timeZone: zone };
      const end = { dateTime: '2027-03-02T09:00+10', timeZone: zone };
      const result = await run('create-event', {
        ...EVENT,
        start,
        end,
        dryRun: true,
      });
      expect(result.text).toContain(
        `on ${dateTime} (${zone}) to ${end.dateTime} in your calendar`
      );
    }
  );
});

test.each(['cancel', 'decline', 'delete'])(
  '%s ignores unused blank event fields',
  async (action) => {
    const result = await run('manage-event', {
      action,
      eventId: 'E1',
      start: { dateTime: ' ', timeZone: 'UTC' },
      end: '',
      attendees: [{ email: '', type: 'optional' }],
    });
    expect(result.text).toMatch(/^Authentication required/);
  }
);

test.each(['Sam <sam@example.com>', 'a@b@example.com'])(
  'Focused Inbox refuses %s on set but allows deletion (#571)',
  async (emailAddress) => {
    const change = (action) =>
      run('manage-focused-inbox', { action, emailAddress });
    const result = await change('set');
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/emailAddress: .*without the name/);
    expect(result.text).not.toContain('<sam@example.com>');
    expect(signIn).not.toHaveBeenCalled();
    expect((await change('delete')).text).toMatch(/^Authentication required/);
  }
);

describe('the message stays short', () => {
  const SECRET = 'S3cret'.repeat(500);

  test.each([
    [
      'send-email',
      { to: 'a@x.com', subject: 'S', body: 'b', importance: SECRET },
    ],
    ['create-event', { ...EVENT, start: SECRET }],
    ['create-event', { ...EVENT, attendees: [SECRET] }],
    [
      'create-event',
      { ...EVENT, attendees: [{ email: 'a@x.com', type: SECRET }] },
    ],
    ['export', { ...BATCH, searchQuery: { [SECRET]: 1 } }],
    ['folders', { action: 'list', [SECRET]: 1 }],
    ['send-email', { to: 'a@x.com', subject: 'S', body: { content: SECRET } }],
  ])('%s never echoes a long value whole', async (name, args) => {
    const { text, isError } = await run(name, args);
    expect(isError).toBe(true);
    expect(text).not.toContain('S3cret'.repeat(12));
    expect(text.length).toBeLessThan(900);
  });

  test('a long list of bad items is cut short', async () => {
    const { text } = await run('update-email', {
      action: 'flag',
      ids: Array.from({ length: 5000 }, () => ({})),
    });
    expect(text).toMatch(/ids\[0\]: expected string, got object/);
    expect(text).toMatch(/and 4995 more/);
    expect(text.length).toBeLessThan(900);
  });
});

/**
 * Forms clients really send. Each did the right thing before the check, so
 * each must still reach sign-in.
 */
describe('still accepted', () => {
  test.each([
    ['read-email', { id: 'M\ud83d\ude00' }],
    ['list-events', { startAfter: '2026-01-01T09:00:00+10:00' }],
    ['list-events', { startAfter: '2026-01-01T09:00z' }], // no seconds
    ['list-events', { startAfter: '', subject: null, count: '5' }],
    ['list-events', { count: 500 }],
    ['create-event', EVENT],
    ['create-event', { ...EVENT, start: '2026-03-01T09:00:00.0000000' }],
    ['create-event', { ...EVENT, start: '2026-03-01', end: '2026-03-02' }],
    ['create-event', { ...EVENT, start: '2026-03-01 09:00' }],
    ['create-event', { ...EVENT, start: 'March 1, 2026 09:00' }],
    [
      'create-event',
      {
        ...EVENT,
        start: { dateTime: '2026-03-01T09:00:00', timeZone: 'Europe/Paris' },
        end: { dateTime: '2026-03-01T10:00:00', timeZone: null },
      },
    ],
    [
      'create-event',
      {
        ...EVENT,
        start: '{"dateTime":"2026-03-01T09:00:00","timeZone":"UTC"}',
      },
    ],
    [
      'create-event',
      {
        ...EVENT,
        attendees:
          '["a@x.com", {"email":"room@x.com","type":"resource"}, {"email":"b@x.com","type":null}]',
        body: null,
        dryRun: 'false',
      },
    ],
    [
      'create-event',
      {
        ...EVENT,
        attendees: ['/o=ExchangeLabs/ou=Group/cn=Recipients/cn=bob'],
      },
    ],
    ['manage-event', { action: 'decline', id: 'E1', start: '', comment: '' }],
    ['manage-event', { action: 'cancel', eventId: 'E1', comment: false }],
    ['manage-event', { ...UPDATE, subject: 'S', start: false }],
    ['manage-event', { ...UPDATE, subject: 'S', start: 0 }],
    ['list-events', { startAfter: 0, startBefore: 0, subject: 0 }],
    ['search-emails', { query: 'x', folder: 0, email: 0, from: 0 }],
    ['draft', { action: 'reply', id: 'M1', comment: 'Hi', body: 0 }],
    ['manage-event', { ...UPDATE, attendees: [], categories: '["Work"]' }],
    ['manage-event', { ...UPDATE, reminderMinutesBeforeStart: '15' }],
    ['search-emails', { query: 'x', from: '', receivedAfter: '2026-01' }],
    ['search-emails', { query: 2026 }],
    ['search-emails', { deltaMode: 'true', maxResults: '0' }],
    [
      'export',
      { ...BATCH, searchQuery: '{"from":"a@x.com","maxResults":"5"}' },
    ],
    [
      'export',
      {
        ...BATCH,
        emailIds: null,
        query: null,
        searchQuery: {
          folder: null,
          subject: 'x',
          receivedAfter: '2026-01-01',
        },
      },
    ],
    [
      'manage-event',
      { ...UPDATE, scope: 'series', body: '<p>B</p>', bodyFormat: 'html' },
    ],
    [
      'draft',
      { action: 'reply', id: 'M1', comment: 'a\nb', bodyFormat: 'text' },
    ],
    ['manage-rules', { action: 'reorder', ruleId: 'R1', sequence: '2' }],
    [
      'export',
      {
        target: 'conversation',
        conversationId: 'C1',
        format: 'eml',
        includeAttachments: 'true',
        outputDir: os.tmpdir(),
      },
    ],
    ['export', { ...BATCH, query: 'invoice' }],
    ['export', { ...BATCH, emailIds: '["A","B"]' }],
    ['folders', { action: 'create', name: 2026 }],
    [
      'mailbox-settings',
      { action: 'set-working-hours', daysOfWeek: ['Monday', 'FRIDAY'] },
    ],
    ['get-mail-tips', { recipients: 'a@x.com,b@x.com' }],
    ['get-mail-tips', { recipients: '["a@x.com","b@x.com"]' }],
    ['get-mail-tips', { recipients: ['a@x.com'] }],
    ['manage-focused-inbox', { action: 'delete', emailAddress: 'Bob' }],
    ['find-meeting-rooms', { capacity: '10', floor: -1 }],
  ])('%s %j', async (name, args) => {
    const result = await run(name, args);
    expect(result.text).toMatch(/^Authentication required/);
    expect(signIn).toHaveBeenCalled();
  });
});

test('a value that is a JSON object as text arrives as the object', async () => {
  signIn.mockResolvedValue('token');
  graph.callGraphAPI.mockResolvedValue(SAVED);
  await run('manage-event', {
    ...UPDATE,
    start: '{"dateTime":"2026-03-01T09:00:00","timeZone":"UTC"}',
  });
  const patch = graph.callGraphAPI.mock.calls.find((c) => c[1] === 'PATCH');
  expect(patch[3]).toEqual({
    start: { dateTime: '2026-03-01T09:00:00', timeZone: 'UTC' },
  });
});

test('0 in a text field is left out, not the text "0"', async () => {
  signIn.mockResolvedValue('token');
  graph.callGraphAPI.mockReset().mockResolvedValue(SAVED);
  await run('manage-event', { action: 'decline', eventId: 'E1', comment: 0 });
  await run('send-email', {
    to: 'a@example.com',
    cc: 0,
    bcc: 0,
    subject: 'S',
    body: 'B',
  });
  const sent = (path) =>
    graph.callGraphAPI.mock.calls.find((call) => call[2].endsWith(path))[3];
  expect(sent('/decline').comment).toBeUndefined();
  expect(sent('/sendMail').message.ccRecipients).toBeUndefined();
  expect(sent('/sendMail').message.bccRecipients).toBeUndefined();
});

describe.each([[0], [false]])('%j in a text field is left out', (filler) => {
  const send = async (name, args) => {
    signIn.mockResolvedValue('token');
    graph.callGraphAPI.mockReset().mockResolvedValue(SAVED);
    const { text } = await run(name, args);
    const write = graph.callGraphAPI.mock.calls.find((c) => c[1] !== 'GET');
    return { text, data: write && write[3] };
  };

  test('on an update nothing is sent for it', async () => {
    const { data } = await send('manage-event', {
      ...UPDATE,
      showAs: 'busy',
      subject: filler,
      start: filler,
      end: { dateTime: filler },
      body: filler,
      location: filler,
    });
    expect(data).toEqual({ showAs: 'busy' });
  });

  test('a contact field is not cleared or set to it', async () => {
    const { data } = await send('manage-contact', {
      action: 'update',
      id: 'C1',
      firstName: 'Ann',
      lastName: filler,
      notes: filler,
    });
    expect(data).toEqual({ givenName: 'Ann' });
  });

  test('a required one is missing', async () => {
    const { text, data } = await send('send-email', {
      to: filler,
      subject: 'S',
      body: 'B',
    });
    expect(text).toMatch(/'to' is missing/);
    expect(data).toBeUndefined();
  });

  // A call that names a shared mailbox must never go out as the user (#422).
  test.each([
    ['send-email', { to: 'a@x.com', subject: 'S', body: 'B' }],
    ['draft', { action: 'create', to: 'a@x.com', subject: 'S' }],
  ])('%s refuses it as sharedMailbox', async (name, args) => {
    const { text, data } = await send(name, { ...args, sharedMailbox: filler });
    expect(text).toMatch(/sharedMailbox: expected string/);
    expect(data).toBeUndefined();
  });

  test('a fixed-choice one is still refused', async () => {
    const { text, data } = await send('manage-event', {
      ...UPDATE,
      showAs: filler,
    });
    expect(text).toMatch(/not in allowed values/);
    expect(data).toBeUndefined();
  });
});

test('a long list of malformed objects is refused quickly', async () => {
  const { text } = await expectLinear(
    (length) =>
      Array.from({ length }, () => ({
        emailAddress: { address: 'a@example.com' },
      })),
    3000,
    (attendees) => run('create-event', { ...EVENT, attendees })
  );
  expect(text).toMatch(/attendees\[0\]/);
}, 60000);

test('read-only mode still refuses a valid write, after validation', async () => {
  const before = config.READ_ONLY;
  config.READ_ONLY = true;
  try {
    expect((await run('create-event', EVENT)).text).toMatch(/read-only/i);
    expect(
      (await run('create-event', { ...EVENT, start: 'soon' })).text
    ).toMatch(/start: expected/);
  } finally {
    config.READ_ONLY = before;
  }
});

test.each([
  ['update-email', { action: 'flag', ids: ['M', '\ud800'] }],
  ['manage-event', { action: 'delete', eventId: '\udc00' }],
  ['manage-contact', { action: 'list', folder: '\ud800' }],
  ['attachments', { action: 'view', messageId: 'm', attachmentId: '\udc00' }],
  ['export', { target: 'mime', id: '\ud800' }],
  [
    'apply-category',
    { action: 'set', messageIds: ['M', '\udc00'], categories: ['A'] },
  ],
  ['manage-rules', { action: 'delete', ruleId: '\ud800' }],
  ['manage-category', { action: 'delete', categoryId: '\udc00' }],
  ['read-email', { id: '\ud800' }],
  [
    'access-shared-mailbox',
    { sharedMailbox: 'team@example.com', folderId: '\ud800' },
  ],
])('%s refuses a malformed ID before sign-in', async (name, args) => {
  const result = await run(name, args);
  expect(result.text).toMatch(/ID.*Unicode/i);
  expect(result.text).toContain('Next step:');
  expect(result.isError).toBe(true);
  expect(signIn).not.toHaveBeenCalled();
});
