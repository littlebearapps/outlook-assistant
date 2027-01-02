/** Who calendar previews say will or may get mail (#579). */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
const sam = 'sam@outside.org';
const room = 'room@outside.org';
const attendee = (address, type) => ({ emailAddress: { address }, type });
const staff = Array.from({ length: 25 }, (_, i) => `staff${i}@example.com`);

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('token');
});

async function preview(action, current, args = {}, options = {}) {
  const event = {
    id: 'e1',
    type: 'singleInstance',
    subject: 'Review',
    start: { dateTime: '2027-03-01T10:00:00', timeZone: 'UTC' },
    isOrganizer: true,
    attendees: current,
    ...options.event,
  };
  callGraphAPI.mockImplementation((_token, _method, path) => {
    if (path !== 'me') return Promise.resolve(event);
    if (options.unreadable) return Promise.reject(new Error('unavailable'));
    return Promise.resolve({ mail: 'me@example.com' });
  });
  const create = action === 'create';
  const params = create
    ? {
        subject: event.subject,
        start: event.start.dateTime,
        end: '2027-03-01T11:00:00',
        attendees: current.map(({ emailAddress, type }) => ({
          email: emailAddress.address,
          type,
        })),
      }
    : { action, eventId: event.id };
  const result = await dispatch({
    method: 'tools/call',
    params: {
      name: create ? 'create-event' : 'manage-event',
      arguments: { ...params, ...args, dryRun: true },
    },
  });
  expect(result.isError).toBeFalsy();
  expect(callGraphAPI.mock.calls.every(([, method]) => method === 'GET')).toBe(
    true
  );
  // The PATCH body repeats the caller's addresses, even on a silent update.
  return {
    text: result.content[0].text.split('Would PATCH')[0],
    meta: result._meta,
  };
}

test.each(['create', 'update', 'cancel', 'delete'])(
  '%s names the last, external person first and keeps every recipient in metadata',
  async (action) => {
    const current = [
      ...staff.map((address) => attendee(address, 'required')),
      attendee(room, 'resource'),
      attendee(sam, 'optional'),
    ];
    const { text, meta } = await preview(
      action,
      current,
      action === 'update' ? { subject: 'Later' } : {}
    );
    expect(text).toContain(`Attendees:\n- ${sam} (external)\n- ${staff[0]}`);
    expect(text).toContain(`- ${staff[23]}\n- …and 1 more, none external`);
    expect(text).not.toContain(staff[24]);
    expect(text).toContain(`Rooms and resources also notified: ${room}`);
    expect(meta).toMatchObject({ notified: 27, external: 1 });
    expect(meta.recipients).toHaveLength(27);
    expect(meta.recipients).toEqual(
      expect.arrayContaining([
        ...staff.map((address) => ({
          address,
          type: 'required',
          external: false,
        })),
        { address: sam, type: 'optional', external: true },
        { address: room, type: 'resource', external: false },
      ])
    );
  }
);

test('25 people keep their order and the list is not repeated in metadata', async () => {
  const addresses = [...staff.slice(0, 24), sam];
  const { text, meta } = await preview(
    'cancel',
    addresses.map((a) => attendee(a))
  );
  const list = addresses.map((a) => `- ${a}`).join('\n');
  expect(text.split('Attendees:\n')[1]).toBe(`${list} (external)`);
  expect(meta).not.toHaveProperty('recipients');
});

test.each([true, false])(
  'all 30 external people are named, own address unreadable: %s',
  async (unreadable) => {
    const addresses = Array.from(
      { length: 30 },
      (_, i) => `guest${i}@outside.org`
    );
    const { text, meta } = await preview(
      'cancel',
      addresses.map((a) => attendee(a)),
      {},
      { unreadable }
    );
    expect(meta).toMatchObject({
      notified: 30,
      external: unreadable ? null : 30,
    });
    for (const address of addresses) expect(text).toContain(`- ${address}`);
    expect(text).not.toContain('…and');
    expect(meta).not.toHaveProperty('recipients');
  }
);

test.each([
  ['required', 'optional'],
  ['required', 'resource'],
  ['optional', 'required'],
  ['optional', 'resource'],
  ['resource', 'required'],
  ['resource', 'optional'],
  [undefined, 'optional'],
  ['unknown', 'resource'],
])('changing %s to %s may email one external recipient', async (from, type) => {
  const { text, meta } = await preview('update', [attendee(sam, from)], {
    attendees: [{ email: sam, type }],
  });
  const previous = !from || from === 'unknown' ? 'required' : from;
  expect(text).toContain('may email 1 recipient (1 external)');
  expect(text).toContain(
    `Type changed (may be emailed): ${sam} (external) (${previous} → ${type})`
  );
  expect(text).not.toMatch(/added|removed|nobody is emailed/i);
  expect(meta).toMatchObject({ notified: 1, external: 1 });
  expect(meta).not.toHaveProperty('recipients');
});

test('duplicates in either list count once even across types and letter cases', async () => {
  const { text, meta } = await preview(
    'update',
    [attendee(sam, 'resource'), attendee(sam.toUpperCase(), 'required')],
    {
      attendees: [
        { email: sam, type: 'resource' },
        { email: sam.toUpperCase(), type: 'optional' },
      ],
    }
  );
  expect(meta).toMatchObject({ notified: 1, external: 1 });
  expect(text).toContain('required → optional');
  expect(text.match(/sam@outside\.org/gi)).toHaveLength(1);
});

test.each([
  ['optional', 'resource', 'optional'],
  ['resource', 'optional', 'optional'],
  ['required', 'optional', 'required'],
  ['optional', 'required', 'optional'],
  [undefined, 'resource', 'required'],
])(
  'omitting the type keeps the first person in %s, %s',
  async (first, second, type) => {
    const current = [attendee(sam, first), attendee(sam.toUpperCase(), second)];
    const args = { attendees: [sam] };
    const { text, meta } = await preview('update', current, args);
    expect(text).toContain('nobody is emailed');
    expect(meta.patch.attendees).toEqual([attendee(sam, type)]);

    await dispatch({
      method: 'tools/call',
      params: {
        name: 'manage-event',
        arguments: { action: 'update', eventId: 'e1', ...args },
      },
    });
    const patch = callGraphAPI.mock.calls.find(
      ([, method]) => method === 'PATCH'
    );
    expect(patch[3]).toEqual(meta.patch);
  }
);

test('an unchanged or omitted type keeps an attendees-only update silent', async () => {
  const { text, meta } = await preview(
    'update',
    [attendee(sam, 'optional'), attendee(room, 'resource')],
    { attendees: [{ email: sam, type: 'optional' }, room.toUpperCase()] }
  );
  expect(text).toContain('nobody is emailed');
  expect(meta).toMatchObject({ notified: 0, external: 0 });
});

test('mixed attendee changes distinguish definite and possible emails in the total', async () => {
  const { text, meta } = await preview(
    'update',
    [
      attendee(sam, 'required'),
      attendee('gone@outside.org'),
      attendee(staff[0]),
    ],
    {
      attendees: [
        staff[0],
        { email: sam, type: 'resource' },
        { email: room, type: 'resource' },
      ],
    }
  );
  expect(text).toContain('emails 2 recipients and may email 1 more');
  expect(text).toContain('3 recipients (2 external)');
  expect(text).toContain('Removed (sent a cancellation): gone@outside.org');
  expect(text).toContain(
    `Rooms or resources added (sent an invitation): ${room}`
  );
  expect(text).toContain(`Type changed (may be emailed): ${sam}`);
  expect(text).not.toContain(staff[0]);
  expect(meta).toMatchObject({ notified: 3, external: 2 });
});

test('a subject change emails each address once, including a former person and a removal', async () => {
  const { text, meta } = await preview(
    'update',
    [
      ...staff.map((a) => attendee(a)),
      attendee(sam, 'optional'),
      attendee('gone@outside.org'),
    ],
    {
      subject: 'Later',
      attendees: [
        'new@example.com',
        ...staff,
        { email: sam, type: 'resource' },
      ],
    }
  );
  expect(text).toContain('emails 28 recipients (2 external)');
  expect(text).toContain(
    `Type changed: ${sam} (external) (optional → resource)`
  );
  expect(text).not.toMatch(/may be emailed|may email/);
  expect(meta).toMatchObject({ notified: 28, external: 2 });
  expect(meta.recipients).toHaveLength(28);
  expect(meta.recipients).toEqual(
    expect.arrayContaining([
      { address: sam, type: 'resource', external: true },
      { address: 'gone@outside.org', type: 'required', external: true },
    ])
  );
});

test.each([
  [
    true,
    { showAs: 'busy', categories: ['Review'], reminderMinutesBeforeStart: 10 },
  ],
  [false, { attendees: [{ email: sam, type: 'optional' }] }],
])(
  'personal settings or another organiser leave everyone out (organiser: %s)',
  async (isOrganizer, args) => {
    const { text, meta } = await preview('update', [attendee(sam)], args, {
      event: { isOrganizer },
    });
    expect(meta).toMatchObject({ notified: 0, external: 0 });
    expect(meta).not.toHaveProperty('recipients');
    expect(text).not.toContain(sam);
    expect(text).toMatch(/nobody is emailed|aren't sent an update/);
  }
);
