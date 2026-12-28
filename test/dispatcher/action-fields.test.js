/**
 * `manage-event` and `mailbox-settings` each cover several actions with one
 * schema. A field meant for another action used to be dropped, and the call
 * still reported success: a cancellation went out although the caller asked
 * for no response, and automatic replies started at once although the caller
 * gave hours (#536). Now such a call is refused by name, before sign-in.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const config = require('../../config');

const handler = createRequestHandler(TOOLS);

const EVENT = {
  id: 'E',
  type: 'singleInstance',
  subject: 'Planning',
  isOrganizer: true,
  organizer: { emailAddress: { address: 'me@example.com' } },
  attendees: [
    { type: 'required', emailAddress: { address: 'ann@example.com' } },
  ],
  start: { dateTime: '2027-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2027-01-01T10:00:00', timeZone: 'UTC' },
};

/** A value for each field that means something. */
const SAMPLES = {
  comment: 'Sorry',
  sendResponse: false,
  subject: 'New',
  start: '2027-03-01T09:00:00',
  end: { dateTime: '2027-03-01T10:00:00', timeZone: 'UTC' },
  attendees: ['bob@example.com'],
  body: 'Agenda',
  bodyFormat: 'html',
  location: 'Room 2',
  isOnlineMeeting: true,
  sensitivity: 'private',
  showAs: 'busy',
  importance: 'high',
  categories: ['Blue'],
  reminderMinutesBeforeStart: 15,
  section: 'timeZone',
  enabled: true,
  startDateTime: '2027-03-01T09:00:00',
  endDateTime: '2027-03-05T17:00:00',
  internalReplyMessage: 'Away',
  externalReplyMessage: 'Away',
  externalAudience: 'all',
  startTime: '09:00',
  endTime: '17:00',
  daysOfWeek: ['monday'],
  timeZone: 'America/New_York',
};

const UPDATE_FIELDS = [
  ...['subject', 'start', 'end', 'attendees', 'body', 'bodyFormat'],
  ...['location', 'isOnlineMeeting', 'sensitivity', 'showAs', 'importance'],
  ...['categories', 'reminderMinutesBeforeStart'],
];
/** By tool: what every action takes, and what each action adds. */
const TAKES = {
  'manage-event': {
    common: ['action', 'eventId', 'id', 'scope', 'dryRun'],
    update: UPDATE_FIELDS,
    decline: ['comment', 'sendResponse'],
    cancel: ['comment'],
    delete: [],
  },
  'mailbox-settings': {
    common: ['action', 'dryRun'],
    get: ['section'],
    'set-auto-replies': [
      ...['enabled', 'startDateTime', 'endDateTime', 'internalReplyMessage'],
      ...['externalReplyMessage', 'externalAudience'],
    ],
    'set-working-hours': ['startTime', 'endTime', 'daysOfWeek', 'timeZone'],
  },
};
/** The smallest call of each action. */
const PLAIN = {
  'manage-event': {
    update: { eventId: 'E', location: 'Room 1' },
    decline: { eventId: 'E' },
    cancel: { eventId: 'E' },
    delete: { eventId: 'E' },
  },
  'mailbox-settings': {
    get: {},
    'set-auto-replies': { enabled: true },
    'set-working-hours': { startTime: '08:00' },
  },
};

const propertiesOf = (tool) =>
  Object.keys(TOOLS.find((t) => t.name === tool).inputSchema.properties);
const ACTIONS = Object.entries(PLAIN).flatMap(([tool, plain]) =>
  Object.keys(plain).map((action) => [tool, action])
);
const foreignTo = (tool, action) =>
  propertiesOf(tool).filter(
    (name) => ![...TAKES[tool].common, ...TAKES[tool][action]].includes(name)
  );
const FOREIGN = ACTIONS.flatMap(([tool, action]) =>
  foreignTo(tool, action).map((name) => [tool, action, name])
);
const takersOf = (tool, name) =>
  Object.keys(PLAIN[tool]).filter((a) => TAKES[tool][a].includes(name));

let signIn;

async function run(tool, args) {
  callGraphAPI.mockClear();
  signIn.mockClear();
  const result = await handler({
    method: 'tools/call',
    params: { name: tool, arguments: args },
  });
  return {
    isError: Boolean(result.isError),
    text: result.content[0].text,
    requests: callGraphAPI.mock.calls.map(([, method, path, body]) => [
      method,
      path,
      body ?? null,
    ]),
    signedIn: signIn.mock.calls.length > 0,
  };
}

/** Refused before sign-in, naming the call and each of `names`. */
function expectRefused(outcome, tool, action, names) {
  expect(outcome).toMatchObject({
    isError: true,
    requests: [],
    signedIn: false,
  });
  expect(outcome.text).toContain(
    `${tool} action=${action} does not take ${names}. Nothing was sent or changed.`
  );
  expect(outcome.text).toMatch(/\n\nNext steps?:/);
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  callGraphAPI.mockImplementation((_token, _method, path) =>
    Promise.resolve(path.includes('events') ? { ...EVENT } : {})
  );
});
afterEach(() => {
  config.READ_ONLY = false;
  jest.restoreAllMocks();
});

test('the tables above cover every parameter and action', () => {
  for (const [tool, { common, ...actions }] of Object.entries(TAKES)) {
    expect([...common, ...Object.values(actions).flat()].sort()).toEqual(
      expect.arrayContaining(propertiesOf(tool))
    );
    const { action } = TOOLS.find((t) => t.name === tool).inputSchema
      .properties;
    expect(Object.keys(actions).sort()).toEqual([...action.enum].sort());
  }
});

describe('a field of another action is refused by name', () => {
  test.each(FOREIGN)('%s %s: %s', async (tool, action, name) => {
    const args = {
      action,
      ...PLAIN[tool][action],
      [name]: SAMPLES[name],
    };
    const real = await run(tool, args);
    expectRefused(real, tool, action, name);
    // It says where the field belongs.
    for (const taker of takersOf(tool, name)) {
      expect(real.text).toContain(taker);
    }
    // A dry run that has a preview gives the same refusal.
    if (tool === 'manage-event' || action === 'set-auto-replies') {
      expect(await run(tool, { ...args, dryRun: true })).toEqual(real);
    }
  });

  test('several are named together', async () => {
    const args = { action: 'cancel', id: 'E', subject: 'New', body: 'Hi' };
    expectRefused(
      await run('manage-event', args),
      'manage-event',
      'cancel',
      'subject and body'
    );
  });

  test('one that the action does take is not named', async () => {
    const args = { action: 'cancel', id: 'E', comment: 'Off', subject: 'New' };
    expectRefused(
      await run('manage-event', args),
      'manage-event',
      'cancel',
      'subject'
    );
  });
});

describe('sendResponse: false can be honoured only by decline', () => {
  test.each(
    ['update', 'cancel', 'delete'].flatMap((action) =>
      [false, 'false', 0].flatMap((value) =>
        [false, true].map((dryRun) => [action, value, dryRun])
      )
    )
  )('%s with %j, dryRun %j: refused', async (action, value, dryRun) => {
    const outcome = await run('manage-event', {
      action,
      ...PLAIN['manage-event'][action],
      sendResponse: value,
      dryRun,
    });
    expectRefused(outcome, 'manage-event', action, 'sendResponse');
    // An update of your own reminder, say, emails nobody.
    expect(outcome.text).toMatch(
      action === 'cancel' ? /to every attendee/ : /can email/
    );
    // The preview is refused too while the field is there.
    expect(outcome.text).toMatch(/without `sendResponse`.*dryRun: true/);
  });

  test('decline still takes it', async () => {
    const { requests } = await run('manage-event', {
      action: 'decline',
      id: 'E',
      sendResponse: false,
    });
    expect(requests.at(-1)).toEqual([
      'POST',
      'me/events/E/decline',
      { sendResponse: false },
    ]);
  });
});

describe('automatic replies never start with a schedule argument dropped', () => {
  const HOURS = { startTime: '09:00', endTime: '17:00' };
  test.each([
    [
      { enabled: true, ...HOURS, daysOfWeek: ['monday'] },
      'startTime, endTime and daysOfWeek',
      ['startDateTime', 'endDateTime'],
    ],
    [{ enabled: true, startTime: '09:00' }, 'startTime', ['startDateTime']],
    [{ enabled: true, endTime: '17:00' }, 'endTime', ['endDateTime']],
    [
      {
        startDateTime: '2027-03-01T09:00:00',
        endDateTime: '2027-03-05T17:00:00',
        timeZone: 'America/New_York',
      },
      'timeZone',
      ['startDateTime', 'endDateTime', 'offset'],
    ],
    // Refused even when both times carry a zone: the two could disagree.
    [
      {
        startDateTime: '2027-03-01T09:00:00Z',
        endDateTime: '2027-03-05T17:00:00Z',
        timeZone: 'America/New_York',
      },
      'timeZone',
      ['leave `timeZone` out'],
    ],
  ])('%j', async (args, names, says) => {
    const outcome = await run('mailbox-settings', {
      action: 'set-auto-replies',
      ...args,
    });
    expectRefused(outcome, 'mailbox-settings', 'set-auto-replies', names);
    for (const part of says) expect(outcome.text).toContain(part);
  });

  test('without an action the call is a read, so `enabled` is refused', async () => {
    expectRefused(
      await run('mailbox-settings', { enabled: true }),
      'mailbox-settings',
      'get',
      'enabled'
    );
  });
});

describe('what clients send for unused fields still counts as left out', () => {
  const schemaOf = (tool, name) =>
    TOOLS.find((t) => t.name === tool).inputSchema.properties[name];
  /** The fillers a field's type lets through to the action. */
  const fillersFor = (tool, name) => {
    const { type, enum: choices, oneOf } = schemaOf(tool, name);
    // Its default, which some clients fill in, asks for nothing.
    if (name === 'sendResponse') return [null, true, 'true', 1];
    if (name === 'section') return [null, 'all'];
    if (name === 'attendees') {
      const blank = { email: '', type: 'required' };
      return [null, [], '[]', [''], [blank], [' ', blank], ['{"email":""}']];
    }
    if (type === 'array') return [null, [], '[]'];
    if (type === 'boolean') return [null, false, 'false', 0];
    if (type === 'number') return [null, 0, '0'];
    if (choices) return [null];
    const text = [null, '', ' \t', 0, false];
    return oneOf
      ? [
          ...text,
          { dateTime: null },
          { dateTime: '', timeZone: '' },
          // The rest of an object asks for nothing without its main part.
          { dateTime: ' ', timeZone: 'UTC' },
          '{"dateTime":"","timeZone":"UTC"}',
          '{"dateTime":""}',
        ]
      : text;
  };

  test.each(ACTIONS)('%s %s', async (tool, action) => {
    const plain = { action, ...PLAIN[tool][action] };
    const expected = await run(tool, plain);
    expect(expected.isError).toBe(false);
    for (const name of foreignTo(tool, action)) {
      for (const filler of fillersFor(tool, name)) {
        const outcome = await run(tool, { ...plain, [name]: filler });
        expect({ name, filler, ...outcome }).toEqual({
          name,
          filler,
          ...expected,
        });
      }
    }
  });

  test('update still clears with [] and takes 0 and false as values', async () => {
    const { requests } = await run('manage-event', {
      action: 'update',
      id: 'E',
      attendees: [],
      categories: [],
      isOnlineMeeting: false,
      reminderMinutesBeforeStart: 0,
      comment: '',
    });
    expect(requests.at(-1)).toEqual([
      'PATCH',
      'me/events/E',
      {
        attendees: [],
        categories: [],
        isOnlineMeeting: false,
        reminderMinutesBeforeStart: 0,
      },
    ]);
  });

  test('every default the schemas name is one of them', () => {
    const named = Object.keys(TAKES).flatMap((tool) =>
      Object.entries(TOOLS.find((t) => t.name === tool).inputSchema.properties)
        .filter(([, { description }]) => /default/i.test(description))
        .map(([name]) => name)
    );
    // `action` and `dryRun` belong to every action.
    expect(named).toEqual([
      ...['sendResponse', 'dryRun'],
      ...['action', 'section', 'startDateTime', 'dryRun'],
    ]);
  });

  test('a blank reply message still clears it', async () => {
    const { requests } = await run('mailbox-settings', {
      action: 'set-auto-replies',
      internalReplyMessage: '',
      timeZone: '',
    });
    expect(requests[0][2]).toEqual({
      automaticRepliesSetting: { internalReplyMessage: '' },
    });
  });
});

describe('read-only mode answers first, as for every other refusal', () => {
  test.each([
    ['manage-event', { action: 'cancel', id: 'E', sendResponse: false }],
    ['mailbox-settings', { action: 'set-auto-replies', startTime: '09:00' }],
  ])('%s %j', async (tool, args) => {
    config.READ_ONLY = true;
    const outcome = await run(tool, args);
    expect(outcome.text).toContain('read-only mode');
    expect(outcome).toMatchObject({ isError: true, requests: [] });
  });

  test('a read it lets through still refuses a stray field', async () => {
    config.READ_ONLY = true;
    expectRefused(
      await run('mailbox-settings', { action: 'get', timeZone: 'UTC' }),
      'mailbox-settings',
      'get',
      'timeZone'
    );
  });
});
