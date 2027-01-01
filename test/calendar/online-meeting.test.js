/**
 * manage-event update with `body` on an online meeting (#527). Graph replaces
 * the whole body, and an online meeting's body also holds the details people
 * join with: writing a new one can turn the meeting off. So the change is
 * refused, dry runs included, unless Graph says the event is not online.
 *
 * The stub below answers only the fields a read selects, as Graph does.
 */
jest.setTimeout(60_000);

const { expectLinear } = require('../helpers/linear-time');

jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));

const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const config = require('../../config');
const { startGraphStub, json } = require('../helpers/graph-stub');

const handler = createRequestHandler(TOOLS);

const JOIN = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0';
const ZOOM = 'https://us02web.zoom.us/j/123456?pwd=abc';

const EVENT = {
  id: 'E',
  type: 'singleInstance',
  subject: 'Planning',
  isOrganizer: true,
  isCancelled: false,
  isAllDay: false,
  organizer: { emailAddress: { address: 'me@example.com' } },
  attendees: [
    { type: 'optional', emailAddress: { address: 'ann@example.com' } },
  ],
  start: { dateTime: '2027-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2027-01-01T10:00:00', timeZone: 'UTC' },
  isOnlineMeeting: false,
  onlineMeeting: null,
  onlineMeetingUrl: null,
  onlineMeetingProvider: 'unknown',
  body: { contentType: 'html', content: '<p>Old agenda</p>' },
};
const ONLINE = {
  ...EVENT,
  isOnlineMeeting: true,
  onlineMeeting: { joinUrl: JOIN },
  onlineMeetingProvider: 'teamsForBusiness',
  body: { contentType: 'html', content: `<a href="${JOIN}">Join</a>` },
};
/** The event without some fields, as if Graph had left them out. */
const without = (event, ...names) =>
  Object.fromEntries(
    Object.entries(event).filter(([name]) => !names.includes(name))
  );

/**
 * Serve `first` through the dispatcher; every request made, in order. Each
 * item of `onWrites` is what a write in turn throws, and `later` is the event
 * as it is once the first write was refused (an Error: it can't be read).
 * Use `reply` when Graph doesn't echo the patch (#578).
 */
async function update(
  first,
  args,
  { onWrites = [], later = first, reply } = {}
) {
  callGraphAPI.mockReset();
  let event = first;
  let writes = 0;
  const answer = (method, path, body, query) => {
    if (method !== 'GET') {
      const failure = onWrites[writes];
      writes += 1;
      if (failure) {
        event = later;
        throw failure;
      }
      return reply ?? { ...event, ...body };
    }
    if (path === 'me') return { mail: 'me@example.com' };
    if (event instanceof Error) throw event;
    const fields = query.$select.split(',');
    return Object.fromEntries(
      Object.entries(event).filter(
        ([name]) => name === '@odata.etag' || fields.includes(name)
      )
    );
  };
  callGraphAPI.mockImplementation((_token, ...request) =>
    Promise.resolve().then(() => answer(...request))
  );
  const result = await handler({
    method: 'tools/call',
    params: {
      name: 'manage-event',
      arguments: { action: 'update', eventId: 'E', ...args },
    },
  });
  const requests = callGraphAPI.mock.calls.map(
    ([, method, path, body, query, headers]) => ({
      ...{ method, path, body, query, headers },
    })
  );
  return {
    result,
    text: result.content[0].text,
    writes: requests.filter(({ method }) => method !== 'GET'),
    reads: requests.filter(
      ({ method, path }) => method === 'GET' && path === 'me/events/E'
    ).length,
    selected: requests[0]?.query?.$select.split(',') ?? [],
  };
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

/** Nothing written, one read, and the caller told what to do. */
function expectRefused({ result, text, writes }, why) {
  expect(result.isError).toBe(true);
  expect(writes).toEqual([]);
  expect(text).toMatch(why);
  expect(text).toMatch(/[Nn]othing was changed/);
  expect(text).toMatch(/Next steps?:/);
}
/** Each way on that the refusal offers. */
const WAYS_ON = [
  /in Outlook/,
  /without `body`/,
  /ask the user whether to email/,
];
const IS_ONLINE = /online meeting/;

describe('isOnlineMeeting (#578)', () => {
  test('the published parameter explains how to add and remove the meeting', async () => {
    const { tools } = await handler({ method: 'tools/list' });
    const tool = tools.find(({ name }) => name === 'manage-event');
    const { description } = tool.inputSchema.properties.isOnlineMeeting;
    expect(description).toMatch(/true.*online meeting/i);
    expect(description).toMatch(/ignores false.*remove.*Outlook/i);
    expect(description).not.toMatch(/toggle/i);
  });

  describe.each([
    [false, ONLINE, /keeps an online meeting online/i, /remove.*in Outlook/i],
    [true, EVENT, /no online meeting provider/i, /add.*in Outlook/i],
  ])('Graph ignores %s', (wanted, event, reason, advice) => {
    const args = { isOnlineMeeting: wanted };

    test('a flag alone gives an error after the write', async () => {
      const { result, text, writes } = await update(event, args, {
        reply: without(event, 'attendees'),
      });
      expect(writes.map((w) => w.body)).toEqual([args]);
      expect(text).not.toMatch(
        /updated successfully|Fields changed:.*isOnlineMeeting/
      );
      expect(result.isError).toBe(true);
      expect(result._meta.fieldsChanged).toEqual([]);
      expect(result._meta.notApplied).toEqual(['isOnlineMeeting']);
      expect(text).toContain(`isOnlineMeeting is ${event.isOnlineMeeting}`);
      expect(text).toMatch(/attendees may have been sent an update/i);
      expect(text).toMatch(/Next step:.*do not repeat/i);
      expect(text).toMatch(reason);
      expect(text).toMatch(advice);
    });

    test('a subject change still succeeds with a warning', async () => {
      const subject = 'Offsite';
      const reply = { ...event, subject };
      const { result, text } = await update(
        event,
        { subject, ...args },
        { reply }
      );
      expect(result.isError).toBeUndefined();
      expect(text).toMatch(/^Fields changed: subject$/m);
      expect(text).toMatch(/Warning/);
      expect(text).toContain(`isOnlineMeeting is ${event.isOnlineMeeting}`);
      expect(text).toMatch(reason);
      expect(text).toMatch(advice);
      expect(result._meta.fieldsChanged).toEqual(['subject']);
      expect(result._meta.notApplied).toEqual(['isOnlineMeeting']);
    });
  });

  const self = [{ emailAddress: { address: 'ME@example.com' } }];
  test.each([
    ['another organiser', { isOrganizer: false }, false],
    ['only the organiser', { attendees: self }, false],
    ['unknown role', { isOrganizer: undefined, attendees: self }, true],
    ['unknown organiser', { organizer: undefined, attendees: self }, true],
    ['unknown attendees', { attendees: undefined }, true],
    ['unknown address', { attendees: [{}] }, true],
  ])('flag alone with %s', async (_, details, warn) => {
    const { result, text, selected } = await update(
      { ...ONLINE, ...details },
      { isOnlineMeeting: false },
      { reply: { id: 'E', isOnlineMeeting: true } }
    );
    expect(result.isError).toBe(true);
    expect(text.includes('Attendees may have been sent an update.')).toBe(warn);
    expect(selected).toEqual(
      expect.arrayContaining(['isOrganizer', 'organizer', 'attendees'])
    );
    expect(callGraphAPI).toHaveBeenCalledTimes(2);
  });

  test('no attendee warning for an event with nobody invited', async () => {
    const reply = { ...ONLINE, attendees: [] };
    const { result, text } = await update(
      ONLINE,
      { isOnlineMeeting: false },
      { reply }
    );
    expect(result.isError).toBe(true);
    expect(text).not.toMatch(/attendees/i);
  });

  test.each([
    [true, {}, []],
    [false, { subject: 'Moved' }, ['subject']],
  ])(
    'an omitted answer for %s is unconfirmed',
    async (wanted, other, fieldsChanged) => {
      const args = { isOnlineMeeting: wanted, ...other };
      const reply = without({ ...EVENT, ...other }, 'isOnlineMeeting');
      const { result, text } = await update(EVENT, args, { reply });
      expect(result.isError).toBeUndefined();
      expect(result._meta).toMatchObject({
        eventId: 'E',
        confirmed: false,
        fieldsChanged,
      });
      expect(result._meta.notApplied).toBeUndefined();
      expect(text).toMatch(/accepted.*could not be confirmed/);
      expect(text).toMatch(/isOnlineMeeting/);
      expect(text).toMatch(/Next step:.*Outlook/);
      expect(text).not.toMatch(
        /updated successfully|Fields changed:.*isOnlineMeeting/
      );
    }
  );

  test.each([{}, { subject: 'Moved' }])(
    'preview keeps false in the PATCH with %j',
    async (other) => {
      const patch = { ...other, isOnlineMeeting: false };
      const { result, text, writes } = await update(ONLINE, {
        ...patch,
        dryRun: true,
      });
      expect(writes).toEqual([]);
      expect(text).toMatch(/Microsoft will keep.*online/i);
      expect(text).toMatch(/remove.*in Outlook/i);
      expect(text).toContain('"isOnlineMeeting": false');
      expect(text).toContain(
        `Fields that would change: ${other.subject ? 'subject' : 'none'}`
      );
      expect(result._meta.patch).toEqual(patch);
      expect(result._meta.fieldsChanged).toEqual(
        other.subject ? ['subject'] : []
      );
    }
  );

  test.each([
    [true, true],
    [false, false],
    [false, true],
    [true, false],
  ])(
    'a matching answer counts even when the flag was %s and comes back %s',
    async (before, wanted) => {
      const call = await update(before ? ONLINE : EVENT, {
        isOnlineMeeting: wanted,
      });
      expect(call.selected).toContain('isOnlineMeeting');
      expect(call.result.isError).toBeUndefined();
      expect(call.result._meta.fieldsChanged).toEqual(['isOnlineMeeting']);
      expect(call.text).toContain('Fields changed: isOnlineMeeting');
      expect(call.text).not.toMatch(/Warning/);
    }
  );

  test.each([true, false])(
    'preview still lists a matching %s',
    async (isOnlineMeeting) => {
      const { result, text } = await update(isOnlineMeeting ? ONLINE : EVENT, {
        isOnlineMeeting,
        dryRun: true,
      });
      expect(result._meta.fieldsChanged).toEqual(['isOnlineMeeting']);
      expect(text).toContain('Fields that would change: isOnlineMeeting');
      expect(text).not.toMatch(/Microsoft will keep/i);
    }
  );

  test('cancellation during the PATCH still uses its answer', async () => {
    const client = new AbortController();
    callGraphAPI
      .mockReset()
      .mockResolvedValueOnce(EVENT)
      .mockImplementationOnce(() => {
        client.abort();
        return Promise.resolve(ONLINE);
      });
    const result = await handler(
      {
        method: 'tools/call',
        params: {
          name: 'manage-event',
          arguments: { action: 'update', eventId: 'E', isOnlineMeeting: false },
        },
      },
      { signal: client.signal }
    );
    expect(result.isError).toBe(true);
    expect(result._meta.notApplied).toEqual(['isOnlineMeeting']);
    expect(callGraphAPI).toHaveBeenCalledTimes(2);
  });
});

describe.each([false, true])('a new body, dryRun %s', (dryRun) => {
  test.each([
    ['a Teams meeting', ONLINE],
    ['an occurrence', { ...ONLINE, type: 'occurrence', seriesMasterId: 'S' }],
    ['an exception', { ...ONLINE, type: 'exception', seriesMasterId: 'S' }],
    ["someone else's meeting", { ...ONLINE, isOrganizer: false }],
    ['a meeting with no attendees', { ...ONLINE, attendees: [] }],
    // One sign is enough, whatever the others say or leave out.
    ['only isOnlineMeeting', { ...EVENT, isOnlineMeeting: true }],
    [
      'only onlineMeeting',
      { ...EVENT, isOnlineMeeting: false, onlineMeeting: { joinUrl: JOIN } },
    ],
    [
      'onlineMeeting without a link',
      { ...EVENT, isOnlineMeeting: false, onlineMeeting: {} },
    ],
    ['only onlineMeetingUrl', { ...EVENT, onlineMeetingUrl: JOIN }],
    [
      'the join block missing from its body',
      { ...ONLINE, body: { contentType: 'html', content: '<p>Hi</p>' } },
    ],
  ])('is refused on %s', async (_name, event) => {
    const call = await update(event, { body: 'New agenda', dryRun });
    expectRefused(call, IS_ONLINE);
    for (const way of WAYS_ON) expect(call.text).toMatch(way);
    expect(call.reads).toBe(1);
  });

  test('is refused on an online series, after `scope` is settled', async () => {
    const series = { ...ONLINE, type: 'seriesMaster' };
    const args = { body: 'New agenda', dryRun };
    expectRefused(await update(series, args), /whole recurring series/);
    expectRefused(
      await update(series, { ...args, scope: 'series' }),
      IS_ONLINE
    );
  });

  test.each([
    ['a blank body', { body: '' }],
    ['a body that has the join link', { body: `Agenda ${JOIN}` }],
    ['another field too', { body: 'New', subject: 'New' }],
    ['isOnlineMeeting false', { body: 'New', isOnlineMeeting: false }],
    ['isOnlineMeeting true', { body: 'New', isOnlineMeeting: true }],
  ])('is refused with %s', async (_name, args) => {
    expectRefused(await update(ONLINE, { ...args, dryRun }), IS_ONLINE);
  });

  // An absent field is not "false".
  test.each([
    ['left out', without(EVENT, 'isOnlineMeeting')],
    ['null', { ...EVENT, isOnlineMeeting: null }],
  ])('is refused when isOnlineMeeting is %s', async (_name, event) => {
    expectRefused(await update(event, { body: 'New', dryRun }), /didn't say/);
  });

  test.each([
    ['singleInstance', {}],
    ['occurrence', {}],
    ['seriesMaster', { scope: 'series' }],
  ])('goes through on an ordinary %s', async (type, extra) => {
    const call = await update(
      { ...EVENT, type },
      { body: 'New agenda', ...extra, dryRun }
    );
    expect(call.result.isError).toBeUndefined();
    expect(call.reads).toBe(1);
    const patch = { body: { contentType: 'HTML', content: 'New agenda' } };
    if (dryRun) {
      expect(call.writes).toEqual([]);
      expect(call.result._meta.patch).toEqual(patch);
    } else {
      expect(call.writes.map(({ body }) => body)).toEqual([patch]);
    }
    expect(call.text).not.toMatch(/online meeting|join link/i);
  });

  test('a blank body still clears an ordinary event', async () => {
    const call = await update(EVENT, { body: '', dryRun });
    expect(call.result.isError).toBeUndefined();
    if (!dryRun) expect(call.writes[0].body.body.content).toBe('');
  });

  test('other changes to an online meeting go through', async () => {
    const call = await update(ONLINE, {
      subject: 'Moved',
      start: '2027-01-02T09:00:00',
      end: '2027-01-02T10:00:00',
      location: 'Room 2',
      attendees: ['ann@example.com', 'bob@example.com'],
      body: null,
      dryRun,
    });
    expect(call.result.isError).toBeUndefined();
    expect(call.reads).toBe(1);
    expect(call.writes).toHaveLength(dryRun ? 0 : 1);
    // Neither the body nor the online flag was passed.
    expect(call.selected).not.toContain('isOnlineMeeting');
    expect(call.selected).not.toContain('body');
  });

  test('one read asks for everything, each field once', async () => {
    const call = await update(EVENT, {
      body: 'New',
      attendees: ['ann@example.com'],
      dryRun,
    });
    expect(call.reads).toBe(1);
    expect(call.selected).toEqual(
      expect.arrayContaining([
        ...['type', 'seriesMasterId', 'attendees', 'body'],
        ...['isOnlineMeeting', 'onlineMeeting', 'onlineMeetingUrl'],
      ])
    );
    expect(new Set(call.selected).size).toBe(call.selected.length);
    // The type Ann already has is kept (#249).
    const patch = dryRun ? call.result._meta.patch : call.writes[0].body;
    expect(patch.attendees[0].type).toBe('optional');
  });

  // Graph calls these ordinary events, so the change is made, with a warning.
  describe('a join link in the body of an event that is not online', () => {
    const holding = (link) => ({
      ...EVENT,
      body: { contentType: 'html', content: `<a href="${link}">Join</a>` },
    });

    test.each([
      ['Zoom', ZOOM],
      ['Google Meet', 'https://meet.google.com/abc-defg-hij'],
      ['Webex', 'https://acme.webex.com/meet/ann'],
      ['Teams', JOIN],
      ['Teams', 'https://teams.live.com/meet/9876?p=x'],
      [
        'Zoom',
        `https://aus01.safelinks.protection.outlook.com/?url=${encodeURIComponent(ZOOM)}&amp;data=x`,
      ],
    ])('is named when the new body drops it: %s', async (service, link) => {
      const call = await update(holding(link), { body: 'New', dryRun });
      expect(call.result.isError).toBeUndefined();
      expect(call.text).toMatch(/join link/);
      expect(call.text).toContain(`${service} \`https://`);
      // As it can be pasted back: unwrapped, and with a plain `&`.
      if (service === 'Zoom') expect(call.text).toContain(`\`${ZOOM}\``);
      expect(call.writes).toHaveLength(dryRun ? 0 : 1);
    });

    test.each([
      `Agenda\n${ZOOM}`,
      `Join at ${ZOOM}.`,
      `Join at **${ZOOM}**`,
      `<p>Join <a href="${ZOOM}&amp;x=1">here</a></p>`,
      `Join <${ZOOM}>`,
    ])('is not mentioned when the new body has it: %s', async (body) => {
      const call = await update(holding(`${ZOOM}&amp;x=1`), { body, dryRun });
      expect(call.result.isError).toBeUndefined();
      expect(call.text).not.toMatch(/join link/);
    });

    test.each(['&#38;', '&#x26;', '&#038;', '&#X26;'])(
      'nor when it writes the `&` as %s',
      async (amp) => {
        const link = 'https://zoom.us/j/123?pwd=abc&amp;tk=token';
        const body = `<a href="${link.replace('&amp;', amp)}">Join</a>`;
        const call = await update(holding(link), { body, dryRun });
        expect(call.text).not.toMatch(/join link/);
      }
    );

    test('is named when plain text has the `&` as an entity, which breaks it', async () => {
      const link = 'https://zoom.us/j/123?pwd=abc&amp;tk=token';
      const call = await update(holding(link), {
        body: `Join: ${link.replace('&amp;', '&#38;')}`,
        bodyFormat: 'text',
        dryRun,
      });
      expect(call.text).toMatch(/join link/);
    });

    // Another meeting, or a link that no longer lets people in.
    const WEBEX = 'https://acme.webex.com/acme/j.php?MTID=m111';
    const TEAMS = 'https://teams.microsoft.com/meet/123?p=xyz';
    test.each([
      [WEBEX, WEBEX.replace('m111', 'm222')],
      [WEBEX, 'https://acme.webex.com/acme/j.php'],
      [TEAMS, 'https://teams.microsoft.com/meet/123'],
      [TEAMS, 'https://teams.microsoft.com/meet/123?p=XYZ'],
      [`${JOIN}?context=%7b%22Tid%22%3a%221%22%7d`, JOIN],
      [JOIN, JOIN.replace('meeting_x', 'meeting_X')],
      [ZOOM, 'https://us02web.zoom.us/j/123456'],
      [ZOOM, 'https://us02web.zoom.us/j/123456?pwd='],
      [ZOOM, ZOOM.replace('abc', 'ab')],
    ])('%s counts as left out by %s', async (link, other) => {
      const call = await update(holding(link), { body: other, dryRun });
      expect(call.text).toMatch(/a join link that the new one leaves out/);
      expect(call.text).toContain(`\`${link}\``);
    });

    test.each([
      [JOIN, JOIN.replaceAll('%3a', ':')],
      [WEBEX, WEBEX.replace('MTID', 'mtid')],
      [TEAMS, `${TEAMS}&utm=1`],
    ])('%s counts as kept by %s', async (link, same) => {
      const call = await update(holding(link), { body: same, dryRun });
      expect(call.text).not.toMatch(/join link/);
    });

    test('a shorter copy of the same link is not a second one', async () => {
      const content = `https://us02web.zoom.us/j/123456 <a href="${ZOOM}">Join</a>`;
      const event = { ...EVENT, body: { contentType: 'html', content } };
      const lost = await update(event, { body: 'New', dryRun });
      expect(lost.text.match(/`https:[^`]+`/g)).toEqual([`\`${ZOOM}\``]);
      const kept = await update(event, { body: ZOOM, dryRun });
      expect(kept.text).not.toMatch(/join link/);
    });

    test.each([
      ['"', 'ABC_'],
      ['"', 'ABC.'],
      ['"', "A'B!"],
      ["'", 'ABC)'],
    ])('a value between %s is shown whole: %s', async (quote, pwd) => {
      const link = `https://zoom.us/j/1?pwd=${pwd}`;
      const content = `<a href=${quote}${link}${quote}>Join</a>`;
      const call = await update(
        { ...EVENT, body: { contentType: 'html', content } },
        { body: 'New', dryRun }
      );
      expect(call.text).toContain(`\`${new URL(link).href}\``);
    });

    test('at most three are shown, each once, and the rest counted', async () => {
      const link = (n) => `<a href="https://zoom.us/j/${n}">zoom ${n}</a>`;
      const content = [1, 2, 3, 4, 5, 1].map(link).join('');
      const call = await update(
        { ...EVENT, body: { contentType: 'html', content } },
        { body: 'New', dryRun }
      );
      const [line] = /.*join links.*/.exec(call.text);
      expect(line.match(/`https:[^`]+`/g)).toEqual([
        '`https://zoom.us/j/1`',
        '`https://zoom.us/j/2`',
        '`https://zoom.us/j/3`',
      ]);
      expect(line).toContain('2 more');
    });

    test('a very long one is named but not shown', async () => {
      const call = await update(
        holding(`https://zoom.us/j/${'9'.repeat(5000)}`),
        {
          body: 'New',
          dryRun,
        }
      );
      expect(call.text).toMatch(/Zoom \(too long to show\)/);
      expect(call.text).not.toContain('99999');
    });

    test.each([
      ['another site', 'https://example.com/zoom.us/j/1'],
      ['a look-alike host', 'https://zoom.us.example.com/j/1'],
      ['a page that is not a meeting', 'https://zoom.us/pricing'],
    ])('is not seen in %s', async (_name, link) => {
      const call = await update(holding(link), { body: 'New', dryRun });
      expect(call.text).not.toMatch(/join link/);
    });
  });
});

test.each([
  ['https://', 100000],
  ['https://zoom.us/j/1<', 50000],
  ['https://x&gt;', 50000],
  ['="https://', 50000],
  ['="https://zoom.us/j/1=\'', 50000],
  ['=   ', 100000],
  [`https://zoom.us/j/${'.'.repeat(500)}x`, 1000],
])('a hostile body is read in linear time: %j', async (piece, times) => {
  const call = await expectLinear(
    (n) => piece.repeat(n),
    times,
    (content) =>
      update(
        { ...EVENT, body: { contentType: 'html', content } },
        { body: 'New' }
      )
  );
  expect(call.writes).toHaveLength(1);
});

/**
 * Someone can turn an event into an online meeting after it was read. Graph
 * checks `If-Match` on an event PATCH (measured, Dec 2026).
 */
describe('an event that changes after it was read', () => {
  const READ = { ...EVENT, '@odata.etag': 'W/"v1"' };
  const refusedBy = (status, extra) =>
    Object.assign(
      new Error(
        `API call failed with status ${status}: {"error":{"code":"ErrorIrresolvableConflict","message":"SECRET"}}`
      ),
      extra
    );

  test('a new body is sent for the version that was read', async () => {
    const call = await update(READ, { body: 'New', subject: 'S' });
    expect(call.writes).toHaveLength(1);
    expect(call.writes[0].headers).toEqual({ 'If-Match': 'W/"v1"' });
    expect(call.reads).toBe(1);
  });

  test('without a version, it is sent as before', async () => {
    const call = await update(EVENT, { body: 'New' });
    expect(call.writes).toHaveLength(1);
    expect(call.writes[0].headers).toEqual({});
  });

  test('other fields are sent without one', async () => {
    const call = await update(READ, { subject: 'S' });
    expect(call.writes[0].headers).toEqual({});
  });

  /** Exchange gives a new event a new version soon after it is created. */
  const STAMPED = { ...READ, '@odata.etag': 'W/"v2"' };
  test('the final PATCH after a 412 can leave the meeting offline (#578)', async () => {
    const call = await update(
      READ,
      { body: 'New', isOnlineMeeting: true },
      {
        onWrites: [refusedBy(412)],
        later: STAMPED,
        reply: { ...STAMPED, body: { contentType: 'html', content: 'New' } },
      }
    );
    expect(call.writes).toHaveLength(2);
    expect(call.result.isError).toBeUndefined();
    expect(call.result._meta.fieldsChanged).toEqual(['body']);
    expect(call.result._meta.notApplied).toEqual(['isOnlineMeeting']);
    expect(call.text).toMatch(/no online meeting provider/i);
  });
  const expectStale = ({ result, text }) => {
    expect(result.isError).toBe(true);
    expect(text).toMatch(/changed after it was read, so nothing was changed/);
    expect(text).toMatch(/Next step:.*`list-events`/);
    expect(text).not.toContain('SECRET');
  };

  test('a new version of the same event gets the body after all', async () => {
    const call = await update(
      READ,
      { body: 'New', subject: 'S' },
      { onWrites: [refusedBy(412)], later: STAMPED }
    );
    expect(call.result.isError).toBeUndefined();
    expect(call.text).toMatch(/updated successfully/);
    expect(call.reads).toBe(2);
    expect(call.writes.map(({ headers }) => headers)).toEqual([
      { 'If-Match': 'W/"v1"' },
      { 'If-Match': 'W/"v2"' },
    ]);
    expect(call.writes[1].body).toEqual(call.writes[0].body);
  });

  test('attendee types come from the second read too', async () => {
    const ann = { address: 'ann@example.com' };
    const attendees = [{ type: 'resource', emailAddress: ann }];
    const call = await update(
      READ,
      { body: 'New', attendees: ['ann@example.com'] },
      { onWrites: [refusedBy(412)], later: { ...STAMPED, attendees } }
    );
    expect(call.writes).toHaveLength(2);
    expect(call.writes[1].body.attendees[0].type).toBe('resource');
  });

  const bodyOf = (content, contentType = 'html') => ({
    ...STAMPED,
    body: { contentType, content },
  });
  test.each([
    ['its body was changed', bodyOf('<p>Newer agenda</p>')],
    ['its body has another format', bodyOf(EVENT.body.content, 'text')],
    ['its body is left out', without(STAMPED, 'body')],
    ['it became an online meeting', { ...STAMPED, isOnlineMeeting: true }],
    ['it has a join link now', { ...STAMPED, onlineMeetingUrl: JOIN }],
    [
      'Graph no longer says if it is online',
      without(STAMPED, 'isOnlineMeeting'),
    ],
    ['it became a series', { ...STAMPED, type: 'seriesMaster' }],
    ['it has no version', EVENT],
    ['it is gone', refusedBy(404)],
    ['it could not be read', refusedBy(503)],
  ])('a 412 is refused when %s', async (_name, later) => {
    const call = await update(
      READ,
      { body: 'New' },
      { onWrites: [refusedBy(412)], later }
    );
    expectStale(call);
    expect(call.writes).toHaveLength(1);
    expect(call.reads).toBe(2);
  });

  test('a second 412 is refused, and nothing is sent again', async () => {
    const onWrites = [refusedBy(412), refusedBy(412), refusedBy(412)];
    const call = await update(
      READ,
      { body: 'New' },
      { onWrites, later: STAMPED }
    );
    expectStale(call);
    expect(call.writes).toHaveLength(2);
    expect(call.reads).toBe(2);
  });

  test('a second write without a clear answer may have been made', async () => {
    const onWrites = [refusedBy(412), refusedBy(500)];
    const call = await update(
      READ,
      { body: 'New' },
      { onWrites, later: STAMPED }
    );
    expect(call.result.isError).toBe(true);
    expect(call.text).toMatch(/may have been changed/);
    expect(call.writes).toHaveLength(2);
  });

  /**
   * The same update through the real Graph client. `answers` are what Graph
   * gives each PATCH in turn: [status, code], or null for no answer at all.
   */
  async function throughClient(event, args, answers) {
    const graph = await startGraphStub((req, res) => {
      if (req.method === 'GET') return json(res, event);
      const answer = answers[graph.seen('PATCH').length - 1];
      if (!answer) return undefined;
      const [status, code] = answer;
      const error = { code, message: 'SECRET' };
      return json(res, { error }, status, { 'retry-after': '1' });
    });
    try {
      callGraphAPI.mockImplementation(
        jest.requireActual('../../utils/graph-api').callGraphAPI
      );
      const result = await handler({
        method: 'tools/call',
        params: {
          name: 'manage-event',
          arguments: { action: 'update', eventId: 'E', ...args },
        },
      });
      return { result, text: result.content[0].text, graph };
    } finally {
      await graph.stop();
    }
  }
  const LINKED = {
    ...READ,
    body: { contentType: 'html', content: `<a href="${ZOOM}">Join</a>` },
  };
  const UNCERTAIN = /Next step: The event may have been changed.*`list-events`/;

  // The change may be this update's own: saved, then answered with an error.
  test.each([
    [
      'a 412 after a 503',
      [
        [503, 'Busy'],
        [412, 'Conflict'],
      ],
      '412 Conflict',
    ],
    [
      'a 403 after a 504',
      [
        [504, 'Slow'],
        [403, 'Denied'],
      ],
      '403 Denied',
    ],
    ['a 500', [[500, 'Boom']], '500 Boom'],
    ['no answer', [null], 'ETIMEDOUT'],
  ])('%s may be a change that was made', async (_name, answers, label) => {
    const { REQUEST_TIMEOUT_MS } = config;
    if (answers.includes(null)) config.REQUEST_TIMEOUT_MS = 100;
    try {
      const { result, text, graph } = await throughClient(
        LINKED,
        { body: 'New' },
        answers
      );
      expect(graph.seen('PATCH')).toHaveLength(answers.length);
      expect(graph.seen('GET')).toHaveLength(1);
      expect(graph.seen('PATCH')[0].headers['if-match']).toBe('W/"v1"');
      expect(result.isError).toBe(true);
      expect(text).toContain(`Error updating event (${label}).`);
      expect(text).toMatch(UNCERTAIN);
      expect(text).toMatch(/emailed/);
      expect(text).toMatch(/only the start of the body.*in Outlook/);
      // The old body may be gone, so this is the last sight of its link.
      expect(text).toContain(`\`${ZOOM}\``);
      expect(text).not.toMatch(/nothing was changed|refused|SECRET/i);
    } finally {
      config.REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
    }
  });

  test('without a dropped link there is no warning of one', async () => {
    const { text } = await throughClient(READ, { body: 'New' }, [
      [500, 'Boom'],
    ]);
    expect(text).toMatch(UNCERTAIN);
    expect(text).not.toMatch(/join link/);
  });

  test.each([[412], [400], [403]])(
    'a plain %d changed nothing, so no link is reported lost',
    async (status) => {
      const { result, text } = await throughClient(LINKED, { body: 'New' }, [
        [status, 'No'],
        [status, 'No'],
      ]);
      expect(result.isError).toBe(true);
      expect(text).not.toMatch(/may have been|join link/);
    }
  );

  test('a read that failed changed nothing', async () => {
    const graph = await startGraphStub((_req, res) =>
      json(res, { error: { code: 'Boom' } }, 500)
    );
    callGraphAPI.mockImplementation(
      jest.requireActual('../../utils/graph-api').callGraphAPI
    );
    const { content } = await handler({
      method: 'tools/call',
      params: {
        name: 'manage-event',
        arguments: { action: 'update', eventId: 'E', body: 'New' },
      },
    });
    await graph.stop();
    expect(graph.seen('PATCH')).toHaveLength(0);
    expect(content[0].text).not.toMatch(/may have been/);
  });
});
