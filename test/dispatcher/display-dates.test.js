/** The same instant everywhere a caller sees it (#587). */
const fs = require('fs');
const os = require('os');
const { join } = require('path');
const { execFileSync } = require('child_process');
const config = require('../../config');
const mockData = require('../../utils/mock-data');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();
const dispatch = createRequestHandler(TOOLS);
const call = async (name, args) => {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const text = result.content[0].text;
  if (result.isError) throw new Error(text);
  return { text, meta: result._meta };
};
const receivedDateTime = '2026-03-01T22:30:00Z';
const moment = '2 Mar 2026, 9:30 am GMT+11:00';
const message = {
  id: 'm',
  subject: 'Test',
  conversationId: 'c',
  receivedDateTime,
  lastModifiedDateTime: receivedDateTime,
  createdDateTime: receivedDateTime,
  internetMessageHeaders: [{ name: 'Date', value: 'original header' }],
  body: { contentType: 'text', content: receivedDateTime },
};
let graph;
beforeEach(() => {
  jest.replaceProperty(config, 'USE_TEST_MODE', true);
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  graph = jest
    .spyOn(mockData, 'simulateGraphAPIResponse')
    .mockImplementation((method, path) =>
      method === 'GET' && path.endsWith('/messages')
        ? { value: [message] }
        : message
    );
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test.each([
  ['search-emails', {}, 'Date: '],
  ['search-emails', { outputVerbosity: 'full' }, 'Date | '],
  ['search-emails', { conversationId: 'c' }, '**Date:** '],
  ['read-email', { id: 'm' }, '**Date:** '],
  ['read-email', { id: 'm', headersMode: true }, '**Received**: '],
  [
    'draft',
    { action: 'create', subject: 'Test', body: 'text', to: 'a@example.org' },
    '**Modified**: ',
  ],
  ['manage-contact', { action: 'get', id: 'm' }, '**Created**: '],
  ['manage-contact', { action: 'get', id: 'm' }, '**Modified**: '],
  [
    'update-email',
    { action: 'flag', id: 'm', dueDateTime: receivedDateTime },
    '**Due**: ',
  ],
])('%s %j shows %s in the configured zone', async (name, args, label) => {
  const { text } = await call(name, args);
  expect(text).toContain(label + moment);
  if (args.headersMode) expect(text).toContain('original header');
});

test('grouped conversations show local days', async () => {
  const { text } = await call('search-emails', { groupByConversation: true });
  expect(text).toContain('2 Mar 2026 → 2 Mar 2026');
});

test('single export dates, keeping the UTC filename and body', async () => {
  const { text, meta } = await call('export', {
    target: 'message',
    id: 'm',
    format: 'markdown',
  });
  expect(text).toContain(`| Date | ${moment} |`);
  expect(meta.filePath).toContain('2026-03-01');
  const file = fs.readFileSync(meta.filePath, 'utf8');
  expect(file).toContain(`**Date:** ${moment}`);
  expect(file).toContain(receivedDateTime);
});

test.each(['markdown', 'html'])(
  'conversation %s shows local export and message times',
  async (format) => {
    jest.useFakeTimers({ now: Date.parse('2026-04-04T16:30Z') });
    const { meta } = await call('export', {
      target: 'conversation',
      conversationId: 'c',
      format,
    });
    const file = fs.readFileSync(meta.files[0], 'utf8');
    expect(file).toContain('5 Apr 2026, 2:30 am GMT+10:00');
    expect(file).toContain(moment);
    expect(file).toContain(receivedDateTime);
  }
);

test('a malformed date cannot prevent a readable conversation export', async () => {
  graph.mockReturnValue({
    value: [{ ...message, receivedDateTime: 'odd\n<img>' }],
  });
  const { meta } = await call('export', {
    target: 'conversation',
    conversationId: 'c',
    format: 'markdown',
  });
  expect(fs.readFileSync(meta.files[0], 'utf8')).toContain(
    '**Date**: odd &lt;img>'
  );
});

test.each(['markdown', 'html', 'csv', 'json'])(
  'conversation %s tolerates blank and unreadable dates (#587)',
  async (format) => {
    graph.mockReturnValue({
      value: ['', 'unreadable'].map((date, index) => ({
        ...message,
        id: String(index),
        receivedDateTime: date,
      })),
    });
    const { text, meta } = await call('export', {
      target: 'conversation',
      conversationId: 'c',
      format,
    });
    const file = fs.readFileSync(meta.files[0], 'utf8');
    expect(meta.files[0]).toContain('unknown-date');
    expect(file).toContain('unreadable');
    expect(text + file).not.toMatch(/NaN|Invalid Date/);
    if (format === 'markdown' || format === 'html') {
      expect(file).toContain('Unknown');
    }
    if (format === 'json') {
      expect(JSON.parse(file).messages.map((m) => m.receivedDateTime)).toEqual([
        '',
        'unreadable',
      ]);
    }
  }
);

test.each([
  ['', 'Unknown'],
  ['bad <date>', 'bad &lt;date>'],
])(
  'a grouped thread keeps a readable range for %j (#587)',
  async (date, shown) => {
    graph.mockReturnValue({ value: [{ ...message, receivedDateTime: date }] });
    const { text } = await call('search-emails', { groupByConversation: true });
    expect(text).toContain(`**Date Range**: ${shown} → ${shown}`);
  }
);

const create = {
  subject: 'Test',
  start: receivedDateTime,
  end: '2026-03-01T23:30:00Z',
};
const update = { action: 'update', eventId: 'm', subject: 'New' };
const event = {
  id: 'm',
  type: 'singleInstance',
  start: { dateTime: '2026-03-01T22:30:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-03-02T10:30:00', timeZone: 'Australia/Melbourne' },
};
test.each([
  ['create-event', create],
  ['manage-event', update],
])(
  '%s gives UTC and local time, preserving Graph values',
  async (name, args) => {
    graph.mockReturnValue(event);
    const { text, meta } = await call(name, args);
    expect(text).toContain(`**Start**: 2026-03-01T22:30:00.000Z (${moment})`);
    expect(text).toContain(
      '**End**: 2026-03-01T23:30:00.000Z (2 Mar 2026, 10:30 am GMT+11:00)'
    );
    expect(meta).toMatchObject({ start: event.start, end: event.end });
  }
);

test('all-day boundaries stay on their calendar dates west of UTC', async () => {
  config.DEFAULT_TIMEZONE = 'America/Los_Angeles';
  graph.mockReturnValue({
    ...event,
    isAllDay: true,
    start: { dateTime: '2026-03-01T00:00:00', timeZone: 'UTC' },
    end: { dateTime: '2026-03-02T00:00:00', timeZone: 'UTC' },
  });
  const { text } = await call('manage-event', update);
  expect(text).toContain('**All day**: 1 Mar 2026');
  expect(text).not.toMatch(/\*\*(Start|End)\*\*|1 Mar 2026 to/);
  expect(text).not.toContain('00:00');
});

test.each([
  [
    'create-event',
    create,
    '14:00:00.0000000',
    '13:00:00.0000000',
    '5 Apr 2026, 1:00 am GMT+11:00',
    '5 Apr 2026, 11:00 pm GMT+10:00',
  ],
  [
    'manage-event',
    update,
    '00:00:00',
    '00:00:00.001',
    '4 Apr 2026, 11:00 am GMT+11:00',
    '5 Apr 2026, 10:00 am GMT+10:00',
  ],
  [
    'manage-event',
    update,
    '14:00:00',
    '00:00:00',
    '5 Apr 2026, 1:00 am GMT+11:00',
    '5 Apr 2026, 10:00 am GMT+10:00',
  ],
])(
  '%s shows both times for non-midnight all-day boundaries (#%#)',
  async (name, args, start, end, localStart, localEnd) => {
    const from = `2026-04-04T${start}`;
    const to = `2026-04-05T${end}`;
    graph.mockReturnValue({
      ...event,
      isAllDay: true,
      start: { dateTime: from, timeZone: 'UTC' },
      end: { dateTime: to, timeZone: 'UTC' },
    });
    const { text } = await call(name, args);
    const utc = (value) => new Date(`${value}Z`).toISOString();
    expect(text).toContain(
      [
        '**All day**: yes',
        `**Start**: ${utc(from)} (${localStart})`,
        `**End**: ${utc(to)} (${localEnd})`,
      ].join('\n')
    );
  }
);

test('all-day creation shows the first through last day in the event zone', async () => {
  config.DEFAULT_TIMEZONE = 'America/Los_Angeles';
  const timeZone = 'Australia/Melbourne';
  const days = {
    ...event,
    isAllDay: true,
    start: { dateTime: '2026-12-26T00:00:00.0000000', timeZone },
    end: { dateTime: '2026-12-29T00:00:00', timeZone },
  };
  graph.mockReturnValue(days);
  const { text, meta } = await call('create-event', create);
  expect(text).toContain('**All day**: 26 Dec 2026 to 28 Dec 2026');
  expect(text).not.toMatch(/\*\*(Start|End)\*\*|29 Dec/);
  expect(meta).toMatchObject({ start: days.start, end: days.end });
});

test.each([
  'bad\n<img>',
  '2026-02-30T00:00:00',
  '2026-03-02Tbad',
  '2026-03-01T00:00:00',
])('unusable all-day end %s keeps both raw boundaries', async (end) => {
  graph.mockReturnValue({
    ...event,
    isAllDay: true,
    start: { dateTime: '2026-03-01T00:00:00', timeZone: 'UTC' },
    end: { dateTime: end, timeZone: 'UTC' },
  });
  const { text } = await call('manage-event', update);
  expect(text).toContain('**Start**: 2026-03-01T00:00:00 (UTC)');
  expect(text).toContain(
    `**End**: ${end.startsWith('bad') ? 'bad &lt;img>' : end} (UTC)`
  );
  expect(text).not.toContain('**All day**');
});

test('unreadable event times keep the zone and stay on one line', async () => {
  graph.mockReturnValue({
    ...event,
    start: { dateTime: 'bad\n<img>', timeZone: 'Unknown/Zone' },
  });
  expect((await call('create-event', create)).text).toContain(
    'bad &lt;img> (Unknown/Zone)'
  );
});

test('bad dates never become a false time, a broken table or a NaN span', async () => {
  graph.mockImplementation((_method, path) =>
    path.endsWith('/messages')
      ? { value: [{ receivedDateTime: 'odd|\n<img>' }] }
      : { id: 'p', totalItemCount: 1 }
  );
  const { text, meta } = await call('folders', {
    action: 'stats',
    outputVerbosity: 'full',
  });
  expect(text).toContain('odd\\| &lt;img>');
  expect(text).not.toMatch(/NaN|Invalid Date/);
  expect(meta).not.toHaveProperty('spanDays');
});

// Start Node afresh so both Intl's default language and the host zone change.
function inHost(TZ, LANG) {
  const script = `
    const config = require('./config');
    config.USE_TEST_MODE = true;
    require('./auth').tokenStorage.getValidAccessToken = async () => 't';
    const value = [{id:'m', receivedDateTime:'2026-03-01T22:30:00Z'}];
    require('./utils/mock-data').simulateGraphAPIResponse = (_,path) =>
      path.endsWith('/messages') ? {value} :
        {id:'p',displayName:'Inbox',totalItemCount:12345};
    const dispatch = require('./request-handler').createRequestHandler(require('./tools').TOOLS);
    async function run(name,args) {
      const result = await dispatch({method:'tools/call',params:{name,arguments:args}});
      return result.content[0].text;
    }
    Promise.all([
      run('access-shared-mailbox',{sharedMailbox:'team@example.com'}),
      run('search-emails',{}),
      run('folders',{action:'stats'}),
      run('folders',{action:'stats', outputVerbosity:'full'}),
    ]).then(text => require('fs').writeFileSync(process.argv[1],JSON.stringify(text)));
  `;
  const file = join(os.tmpdir(), `${LANG}-${TZ.replaceAll('/', '-')}.json`);
  execFileSync(process.execPath, ['-e', script, file], {
    env: {
      TZ,
      LANG,
      PATH: process.env.PATH,
      HOME: os.tmpdir(),
      OUTLOOK_SHARED_MAILBOX: 'read',
      OUTLOOK_DEFAULT_TIMEZONE: 'Australia/Melbourne',
    },
    stdio: 'inherit',
  });
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
test('host zone and language cannot change email lists, ranges or counts', () => {
  const results = inHost('UTC', 'en_US.UTF-8');
  expect(inHost('America/Los_Angeles', 'en_US.UTF-8')).toEqual(results);
  expect(inHost('UTC', 'de_DE.UTF-8')).toEqual(results);
  const [shared, search, range, full] = results;
  for (const text of [shared, search, full]) expect(text).toContain(moment);
  expect(range).toContain('2 Mar 2026 to 2 Mar 2026');
  expect(full).toContain('12,345');
}, 60_000);
