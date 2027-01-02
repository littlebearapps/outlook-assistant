const handleUpdateEvent = require('../../calendar/update');
const { authRequiredError } = require('../../utils/tool-error');
const { DEFAULT_TIMEZONE } = require('../../config');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

/**
 * Pull the PATCH body from a callGraphAPI invocation by name rather than
 * positional index. Documents the expected (accessToken, method, endpoint,
 * body) contract in one place — if the signature changes, only this helper
 * needs updating instead of every test.
 */
function patchBodyOf(call) {
  const [, method, , body] = call;
  expect(method).toBe('PATCH');
  return body;
}

/** The calls that change something: each is preceded by a read (#405). */
function writes() {
  return callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');
}

describe('handleUpdateEvent', () => {
  beforeEach(() => {
    // mockReset() (vs mockClear()) clears both call history AND mock
    // implementations, so validation-only tests below can't accidentally
    // pass because an earlier test left ensureAuthenticated resolved.
    callGraphAPI.mockReset();
    ensureAuthenticated.mockReset();
  });

  test('returns error when eventId is missing', async () => {
    const result = await handleUpdateEvent({ subject: 'foo' });
    expect(result.content[0].text).toBe(
      'Event ID is required to update an event.'
    );
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('returns error when no updatable fields are provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    const result = await handleUpdateEvent({ eventId: 'evt_1' });
    expect(result.content[0].text).toMatch(/No fields to update/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('PATCHes only the subject when subject-only update is requested', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({
      type: 'singleInstance',
      id: 'evt_1',
      subject: 'New',
    });

    await handleUpdateEvent({ eventId: 'evt_1', subject: 'New' });

    expect(writes()).toHaveLength(1);
    const [, method, endpoint, body] = writes()[0];
    expect(method).toBe('PATCH');
    expect(endpoint).toBe('me/events/evt_1');
    expect(body).toEqual({ subject: 'New' });
  });

  test('uses default timezone when start is provided without timezone', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      start: '2026-05-12T10:00:00',
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.start.dateTime).toBe('2026-05-12T10:00:00');
    expect(body.start.timeZone).toBe(DEFAULT_TIMEZONE);
    expect(body.end).toBeUndefined();
  });

  test('honours explicit timezone on start when provided as object', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      start: { dateTime: '2026-05-12T10:00:00', timeZone: 'Europe/London' },
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.start.timeZone).toBe('Europe/London');
  });

  test('updates end with default timezone when string is provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      end: '2026-05-12T17:00:00',
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.end.dateTime).toBe('2026-05-12T17:00:00');
    expect(body.end.timeZone).toBe(DEFAULT_TIMEZONE);
    expect(body.start).toBeUndefined();
  });

  test('replaces the attendee list when attendees is provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI
      .mockResolvedValueOnce({
        id: 'evt_1',
        type: 'singleInstance',
        attendees: [],
      })
      .mockResolvedValueOnce({ id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['alice@example.com', 'bob@example.com'],
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(2);
    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([
      { emailAddress: { address: 'alice@example.com' }, type: 'required' },
      { emailAddress: { address: 'bob@example.com' }, type: 'required' },
    ]);
  });

  test('clears attendees when an empty array is passed', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', attendees: [] });

    // [] needs no lookup of current attendee types.
    expect(writes()).toHaveLength(1);
    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([]);
  });

  // ── Attendee types (#249) ────────────────────────────────────────────

  const CURRENT_ATTENDEES = {
    type: 'singleInstance',
    id: 'evt_1',
    attendees: [
      {
        type: 'optional',
        emailAddress: { name: 'Opt', address: 'opt@example.com' },
        status: { response: 'none' },
      },
      {
        type: 'resource',
        emailAddress: { name: 'Room', address: 'room@example.com' },
        status: { response: 'none' },
      },
    ],
  };

  test('string attendees keep the type they already have on the event', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI
      .mockResolvedValueOnce(CURRENT_ATTENDEES)
      .mockResolvedValueOnce({ id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['opt@example.com', 'room@example.com', 'new@example.com'],
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(2);
    const [, getMethod, getEndpoint, getBody, getQuery] =
      callGraphAPI.mock.calls[0];
    expect(getMethod).toBe('GET');
    expect(getEndpoint).toBe('me/events/evt_1');
    expect(getBody).toBeNull();
    expect(getQuery).toEqual({ $select: 'type,seriesMasterId,attendees' });

    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([
      { emailAddress: { address: 'opt@example.com' }, type: 'optional' },
      { emailAddress: { address: 'room@example.com' }, type: 'resource' },
      { emailAddress: { address: 'new@example.com' }, type: 'required' },
    ]);
  });

  test('matches current attendees case-insensitively', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI
      .mockResolvedValueOnce(CURRENT_ATTENDEES)
      .mockResolvedValueOnce({ id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['OPT@Example.com', 'Room@EXAMPLE.com'],
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([
      { emailAddress: { address: 'OPT@Example.com' }, type: 'optional' },
      { emailAddress: { address: 'Room@EXAMPLE.com' }, type: 'resource' },
    ]);
  });

  test('fully typed attendees are sent as given, without reading the current list', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: [
        { email: 'opt@example.com', type: 'required' },
        { email: 'room@example.com', type: 'resource' },
        { email: 'x@example.com', type: 'optional' },
      ],
    });

    expect(writes()).toHaveLength(1);
    expect(callGraphAPI.mock.calls[0][4].$select).toBe('type,seriesMasterId');
    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([
      { emailAddress: { address: 'opt@example.com' }, type: 'required' },
      { emailAddress: { address: 'room@example.com' }, type: 'resource' },
      { emailAddress: { address: 'x@example.com' }, type: 'optional' },
    ]);
  });

  test('an explicit type wins over the current type; untyped entries look it up', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI
      .mockResolvedValueOnce(CURRENT_ATTENDEES)
      .mockResolvedValueOnce({ id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: [
        { email: 'opt@example.com', type: 'required' },
        { email: 'room@example.com' },
      ],
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(2);
    const body = patchBodyOf(writes()[0]);
    expect(body.attendees).toEqual([
      { emailAddress: { address: 'opt@example.com' }, type: 'required' },
      { emailAddress: { address: 'room@example.com' }, type: 'resource' },
    ]);
  });

  test('rejects an invalid attendee type before any Graph call', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: [{ email: 'a@example.com', type: 'chair' }],
    });

    expect(result.content[0].text).toMatch(/Invalid attendee/);
    expect(result.content[0].text).toMatch(/chair/);
    expect(result.isError).toBe(true);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('dryRun reads current attendees and previews the resolved types without PATCHing', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValueOnce(CURRENT_ATTENDEES);

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['opt@example.com', 'room@example.com', 'new@example.com'],
      dryRun: true,
    });

    // A single full event read supplies both attendee types and the preview.
    // Never a PATCH.
    expect(
      callGraphAPI.mock.calls.every(([, method]) => method === 'GET')
    ).toBe(true);
    const eventReads = callGraphAPI.mock.calls.filter(
      ([, method, path]) => method === 'GET' && path === 'me/events/evt_1'
    );
    expect(eventReads).toHaveLength(1);
    expect(eventReads[0][4]).toEqual({
      $select:
        'type,seriesMasterId,subject,start,end,isAllDay,isOrganizer,isCancelled,organizer,attendees,isDraft',
    });
    expect(eventReads[0][5]).toEqual({ Prefer: 'outlook.timezone="UTC"' });
    expect(result.content[0].text).toMatch(/^DRY RUN — nothing was changed\./);
    expect(result.content[0].text).toMatch(/"type": "optional"/);
    expect(result.content[0].text).toMatch(/"type": "resource"/);
    expect(result._meta.patch.attendees).toEqual([
      { emailAddress: { address: 'opt@example.com' }, type: 'optional' },
      { emailAddress: { address: 'room@example.com' }, type: 'resource' },
      { emailAddress: { address: 'new@example.com' }, type: 'required' },
    ]);
  });

  test('a failed attendee lookup stops the update', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockRejectedValueOnce(
      new Error('API call failed with status 404: not found')
    );

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['a@example.com'],
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(callGraphAPI.mock.calls[0][1]).toBe('GET');
    expect(result.content[0].text).toMatch(
      /^Error updating event: could not read it first, so nothing was changed \(404 NotFound\)\./
    );
    expect(result.content[0].text).toContain('list-events');
    expect(result.content[0].text).not.toContain('not found');
  });

  test('updates body as HTML content', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({
      type: 'singleInstance',
      id: 'evt_1',
      isOnlineMeeting: false,
    });

    await handleUpdateEvent({
      eventId: 'evt_1',
      body: 'New notes',
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.body).toEqual({ contentType: 'HTML', content: 'New notes' });
  });

  test('updates location as displayName', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      location: '16 Apex Drive',
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.location).toEqual({ displayName: '16 Apex Drive' });
  });

  test('combines multiple fields in a single PATCH', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({
      type: 'singleInstance',
      id: 'evt_1',
      subject: 'Reschedule',
    });

    await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'Reschedule',
      start: '2026-05-12T10:00:00',
      end: '2026-05-12T17:00:00',
    });

    expect(writes()).toHaveLength(1);
    const body = patchBodyOf(writes()[0]);
    expect(body.subject).toBe('Reschedule');
    expect(body.start.dateTime).toBe('2026-05-12T10:00:00');
    expect(body.end.dateTime).toBe('2026-05-12T17:00:00');
  });

  test('handles authentication errors with the standard message', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'New',
    });
    expect(result.content[0].text).toBe(authRequiredError().content[0].text);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('surfaces Graph API errors to the caller', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'New',
    });
    expect(result.content[0].text).toMatch(
      /^Error updating event: could not read it first, so nothing was changed \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  test('reports which fields were changed in the success output', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({
      type: 'singleInstance',
      id: 'evt_1',
      subject: 'Reschedule',
    });

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'Reschedule',
      location: '16 Apex Drive',
    });

    const text = result.content[0].text;
    expect(text).toMatch(/updated successfully/);
    expect(text).toMatch(/Fields changed:.*subject/);
    expect(text).toMatch(/Fields changed:.*location/);
    expect(result._meta.fieldsChanged).toEqual(
      expect.arrayContaining(['subject', 'location'])
    );
  });

  // ── Extended fields per issue #124 ───────────────────────────────────

  test('updates isOnlineMeeting flag', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', isOnlineMeeting: true });

    const body = patchBodyOf(writes()[0]);
    expect(body.isOnlineMeeting).toBe(true);
  });

  test('coerces truthy/falsy isOnlineMeeting to a real boolean', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', isOnlineMeeting: 0 });

    const body = patchBodyOf(writes()[0]);
    expect(body.isOnlineMeeting).toBe(false);
  });

  test('updates sensitivity when value is allowed', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', sensitivity: 'private' });

    const body = patchBodyOf(writes()[0]);
    expect(body.sensitivity).toBe('private');
  });

  test('rejects an invalid sensitivity value', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      sensitivity: 'top-secret',
    });
    expect(result.content[0].text).toMatch(/Invalid sensitivity/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('updates showAs when value is allowed', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', showAs: 'tentative' });

    const body = patchBodyOf(writes()[0]);
    expect(body.showAs).toBe('tentative');
  });

  test('rejects an invalid showAs value', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      showAs: 'distracted',
    });
    expect(result.content[0].text).toMatch(/Invalid showAs/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('updates importance when value is allowed', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', importance: 'high' });

    const body = patchBodyOf(writes()[0]);
    expect(body.importance).toBe('high');
  });

  test('rejects an invalid importance value', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      importance: 'urgent',
    });
    expect(result.content[0].text).toMatch(/Invalid importance/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('replaces categories with the supplied list', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      categories: ['Personal', 'Travel'],
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.categories).toEqual(['Personal', 'Travel']);
  });

  test('clears categories when an empty array is passed', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({ eventId: 'evt_1', categories: [] });

    const body = patchBodyOf(writes()[0]);
    expect(body.categories).toEqual([]);
  });

  test('updates reminderMinutesBeforeStart when given a valid number', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance', id: 'evt_1' });

    await handleUpdateEvent({
      eventId: 'evt_1',
      reminderMinutesBeforeStart: 30,
    });

    const body = patchBodyOf(writes()[0]);
    expect(body.reminderMinutesBeforeStart).toBe(30);
  });

  test('rejects a negative reminderMinutesBeforeStart', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      reminderMinutesBeforeStart: -5,
    });
    expect(result.content[0].text).toMatch(
      /Invalid reminderMinutesBeforeStart/
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('rejects a non-numeric reminderMinutesBeforeStart', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      reminderMinutesBeforeStart: 'soon',
    });
    expect(result.content[0].text).toMatch(
      /Invalid reminderMinutesBeforeStart/
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  // ── dryRun ───────────────────────────────────────────────────────────

  test('dryRun returns the patch payload without writing', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ type: 'singleInstance' });

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'Preview',
      importance: 'high',
      dryRun: true,
    });

    expect(
      callGraphAPI.mock.calls.every(([, method]) => method === 'GET')
    ).toBe(true);
    expect(result.content[0].text).toMatch(/^DRY RUN — nothing was changed\./);
    expect(result.content[0].text).toMatch(/Preview/);
    expect(result.content[0].text).toMatch(/high/);
    expect(result._meta.dryRun).toBe(true);
    expect(result._meta.patch).toEqual({
      subject: 'Preview',
      importance: 'high',
    });
    expect(result._meta.fieldsChanged).toEqual(
      expect.arrayContaining(['subject', 'importance'])
    );
  });

  test('dryRun still rejects invalid enum values before responding', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      sensitivity: 'top-secret',
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(/Invalid sensitivity/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('dryRun still requires at least one updatable field', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(/No fields to update/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

// #303: the update preview says who would be emailed, like the cancel,
// decline and delete previews.
describe('handleUpdateEvent dryRun recipients (#303)', () => {
  const EVENT = {
    type: 'singleInstance',
    subject: 'Planning',
    start: { dateTime: '2026-10-06T00:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-10-06T00:30:00.0000000', timeZone: 'UTC' },
    isOrganizer: true,
    organizer: { emailAddress: { address: 'me@corp.com' } },
    attendees: [
      { emailAddress: { address: 'me@corp.com' }, type: 'required' },
      { emailAddress: { address: 'colleague@corp.com' }, type: 'required' },
      { emailAddress: { address: 'guest@gmail.com' }, type: 'required' },
    ],
  };

  beforeEach(() => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
    callGraphAPI.mockImplementation((_t, method, path) => {
      if (method !== 'GET') throw new Error(`unexpected ${method}`);
      if (path === 'me') return Promise.resolve({ mail: 'me@corp.com' });
      return Promise.resolve(EVENT);
    });
  });

  test('untyped attendees reuse the one event read without changing notification counts', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['colleague@corp.com', 'guest@gmail.com', 'new@corp.com'],
      dryRun: true,
    });

    const eventReads = callGraphAPI.mock.calls.filter(
      ([, method, path]) => method === 'GET' && path === 'me/events/evt_1'
    );
    expect(eventReads).toHaveLength(1);
    expect(
      callGraphAPI.mock.calls.filter(([, , path]) => path === 'me')
    ).toHaveLength(1);
    expect(
      callGraphAPI.mock.calls.every(([, method]) => method === 'GET')
    ).toBe(true);
    expect(result._meta.patch.attendees).toEqual([
      { emailAddress: { address: 'colleague@corp.com' }, type: 'required' },
      { emailAddress: { address: 'guest@gmail.com' }, type: 'required' },
      { emailAddress: { address: 'new@corp.com' }, type: 'required' },
    ]);
    expect(result._meta).toMatchObject({ notified: 1, external: 0 });
    expect(result.content[0].text).toMatch(
      /Added \(sent an invitation\): new@corp\.com/
    );
  });

  test('names the attendees an organiser update emails, with the external count', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      start: '2026-10-06T11:00:00',
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).toMatch(/emails an update to 2 attendees \(1 external\)/);
    expect(text).toMatch(/- guest@gmail\.com \(external\)/);
    expect(text).toMatch(/- colleague@corp\.com/);
    expect(result._meta).toMatchObject({ notified: 2, external: 1 });
  });

  test('lists who an attendee change adds and removes', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['colleague@corp.com', 'new@corp.com'],
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).toMatch(/Added \(sent an invitation\): new@corp\.com/);
    expect(text).toMatch(/Removed \(sent a cancellation\): guest@gmail\.com/);
  });

  test('says nobody is emailed when only personal fields change', async () => {
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      reminderMinutesBeforeStart: 30,
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(/attendees aren't sent an update/);
    expect(result._meta.notified).toBe(0);
  });

  test("says nobody is emailed when you aren't the organiser", async () => {
    callGraphAPI.mockImplementation((_t, method, path) =>
      path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...EVENT, isOrganizer: false })
    );
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'x',
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(
      /changes only your copy and nobody is emailed/
    );
  });

  test('says nobody is emailed for an event without attendees', async () => {
    callGraphAPI.mockImplementation((_t, method, path) =>
      path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...EVENT, attendees: [] })
    );
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'x',
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(
      /no attendees, so nobody is emailed/
    );
  });

  test('adding only yourself says only you are an attendee (#376)', async () => {
    callGraphAPI.mockImplementation((_t, method, path) =>
      path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...EVENT, attendees: [] })
    );
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['ME@corp.com'],
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).toContain(
      'Only you are an attendee, so nobody else is emailed.'
    );
    expect(text).not.toMatch(/no attendees/);
    expect(result._meta.notified).toBe(0);
  });
});

test.each([{ subject: 'x' }, { attendees: ['a@corp.com'] }])(
  'update dryRun reports an ID the client refuses (%j)',
  async (changes) => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('Invalid resource path: an ID must not …'), {
        nextStep: 'Pass the ID exactly as listed.',
      })
    );
    const result = await handleUpdateEvent({
      eventId: 'a/b',
      ...changes,
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Invalid resource path/);
    expect(result.content[0].text).not.toMatch(/Would PATCH/i);
  }
);

test.each([
  [401, { graphCode: 'InvalidAuthenticationToken' }, /Authentication required/],
  [403, { graphCode: 'ErrorAccessDenied' }, /403 ErrorAccessDenied/],
  [404, { graphCode: 'ErrorItemNotFound' }, /list-events/],
  // A retry after a 5xx got the real answer.
  [404, { graphCode: 'ErrorItemNotFound', afterServerError: true }, /404/],
])(
  'update dryRun reports an event Graph refuses to read (%i %j)',
  async (status, details, expected) => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error(`API call failed with status ${status}`), {
        status,
        ...details,
      })
    );
    const result = await handleUpdateEvent({
      eventId: 'evt_gone',
      subject: 'x',
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(expected);
    expect(result.content[0].text).not.toMatch(/Would PATCH/i);
    expect(
      callGraphAPI.mock.calls.every(([, method]) => method === 'GET')
    ).toBe(true);
  }
);

// Until #405 a dry run guessed after these. It can't say whether one
// occurrence or a whole series would change, and the real call would refuse.
test.each([
  ['503', { status: 503 }],
  ['408', { status: 408 }],
  ['429', { status: 429 }],
  ['a dropped connection', { code: 'ECONNRESET' }],
])(
  'update dryRun is refused when the event cannot be read (%s)',
  async (_name, details) => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('API call failed'), details)
    );
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'x',
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /could not read it first, so nothing was changed/
    );
    expect(result.content[0].text).not.toMatch(/Would PATCH/i);
  }
);

// CodeRabbit review on #308: attendee-only updates email only who changed;
// a room-only meeting still notifies its room.
describe('handleUpdateEvent dryRun recipients, review follow-ups', () => {
  const base = {
    type: 'singleInstance',
    subject: 'Planning',
    start: { dateTime: '2026-10-06T00:00:00.0000000', timeZone: 'UTC' },
    isOrganizer: true,
    organizer: { emailAddress: { address: 'me@corp.com' } },
  };
  const mockEvent = (attendees) =>
    callGraphAPI.mockImplementation((_t, method, path) =>
      path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...base, attendees })
    );

  beforeEach(() => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
  });

  test('an attendee-only change emails only the people added or removed', async () => {
    mockEvent([
      { emailAddress: { address: 'keep@corp.com' }, type: 'required' },
      { emailAddress: { address: 'gone@gmail.com' }, type: 'required' },
    ]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['keep@corp.com', 'new@corp.com'],
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).toMatch(
      /Only the people and rooms added or removed are emailed/
    );
    expect(text).toMatch(/Added \(sent an invitation\): new@corp\.com/);
    expect(text).toMatch(/Removed \(sent a cancellation\): gone@gmail\.com/);
    expect(text).not.toMatch(/keep@corp\.com \(/);
    expect(result._meta).toMatchObject({ notified: 2, external: 1 });
  });

  test('an attendee list that does not change emails nobody', async () => {
    mockEvent([
      { emailAddress: { address: 'keep@corp.com' }, type: 'required' },
    ]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['keep@corp.com'],
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(/No attendee is added or removed/);
    expect(result._meta.notified).toBe(0);
  });

  test('a room-only meeting is not reported as emailing nobody', async () => {
    mockEvent([
      { emailAddress: { address: 'room1@corp.com' }, type: 'resource' },
    ]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      start: '2026-10-06T12:00:00',
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).not.toMatch(/nobody is emailed/);
    expect(text).toMatch(/rooms or resources are sent the update/);
    expect(text).toMatch(/room1@corp\.com/);
    expect(result._meta.notified).toBe(1);
  });
});

// #323: removed attendees get a cancellation and rooms are emailed too, so
// both count towards `notified`/`external`.
describe('handleUpdateEvent dryRun counts removed attendees and rooms (#323)', () => {
  const base = {
    type: 'singleInstance',
    subject: 'Planning',
    start: { dateTime: '2026-10-06T00:00:00.0000000', timeZone: 'UTC' },
    isOrganizer: true,
    organizer: { emailAddress: { address: 'me@corp.com' } },
  };
  const mockEvent = (attendees) =>
    callGraphAPI.mockImplementation((_t, method, path) => {
      if (method !== 'GET') throw new Error(`unexpected ${method}`);
      return path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...base, attendees });
    });
  const person = (address) => ({ emailAddress: { address }, type: 'required' });
  const room = (address) => ({ emailAddress: { address }, type: 'resource' });

  beforeEach(() => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
  });

  test('a mixed-field update counts the removed attendee it cancels', async () => {
    mockEvent([person('keep@corp.com'), person('gone@gmail.com')]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'Renamed',
      attendees: ['keep@corp.com', 'new@corp.com'],
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(
      /Removed \(sent a cancellation\): gone@gmail\.com/
    );
    // keep + new get the update, gone gets a cancellation.
    expect(result._meta).toMatchObject({ notified: 3, external: 1 });
  });

  test('a mixed-field update counts a removed room', async () => {
    mockEvent([person('keep@corp.com'), room('room1@corp.com')]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'Renamed',
      attendees: ['keep@corp.com'],
      dryRun: true,
    });
    expect(result.content[0].text).toMatch(
      /Rooms or resources removed \(sent a cancellation\): room1@corp\.com/
    );
    expect(result._meta).toMatchObject({ notified: 2, external: 0 });
  });

  test('an attendee-only change that adds a room emails that room', async () => {
    mockEvent([person('keep@corp.com'), room('room1@corp.com')]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: [
        'keep@corp.com',
        'room1@corp.com',
        { email: 'room2@corp.com', type: 'resource' },
      ],
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).not.toMatch(/nobody is emailed/);
    expect(text).toMatch(
      /Rooms or resources added \(sent an invitation\): room2@corp\.com/
    );
    expect(result._meta).toMatchObject({ notified: 1, external: 0 });
  });

  test('an attendee-only change that drops a room emails that room', async () => {
    mockEvent([person('keep@corp.com'), room('room1@corp.com')]);
    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      attendees: ['keep@corp.com'],
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).not.toMatch(/nobody is emailed/);
    expect(text).toMatch(
      /Rooms or resources removed \(sent a cancellation\): room1@corp\.com/
    );
    expect(result._meta).toMatchObject({ notified: 1, external: 0 });
  });
});

// Live-test follow-up to #323: the headline said "2 attendees (2 external)"
// while `_meta` said notified 3 / external 3, so a client that reads only the
// text saw a smaller number. Both now come from one helper.
describe('preview headline and _meta agree (#323)', () => {
  const base = {
    type: 'singleInstance',
    subject: 'Planning',
    start: { dateTime: '2026-10-06T00:00:00.0000000', timeZone: 'UTC' },
    isOrganizer: true,
    organizer: { emailAddress: { address: 'me@corp.com' } },
  };
  const mockEvent = (attendees) =>
    callGraphAPI.mockImplementation((_t, method, path) => {
      if (method !== 'GET') throw new Error(`unexpected ${method}`);
      return path === 'me'
        ? Promise.resolve({ mail: 'me@corp.com' })
        : Promise.resolve({ ...base, attendees });
    });
  const person = (address) => ({ emailAddress: { address }, type: 'required' });
  const room = (address) => ({ emailAddress: { address }, type: 'resource' });

  /** The count and external count the first line of the preview states. */
  function headline(result) {
    const first = result.content[0].text
      .split('\n')
      .find((line) => /emails/.test(line));
    const match =
      /emails (?:an update to |invitations to |a cancellation to )?(\d+) (?:recipients?|attendees?) \((\d+) external/.exec(
        first || ''
      );
    return match
      ? { notified: Number(match[1]), external: Number(match[2]) }
      : null;
  }

  beforeEach(() => {
    callGraphAPI.mockReset();
    ensureAuthenticated.mockReset();
    ensureAuthenticated.mockResolvedValue('token');
  });

  test.each([
    [
      'one person replaced by another',
      [person('a@gmail.com'), person('b@gmail.com')],
      { subject: 'x', attendees: ['a@gmail.com', 'fake.person@example.com'] },
      { notified: 3, external: 3 },
    ],
    [
      'two people replaced and a room added',
      [person('a@gmail.com'), person('b@gmail.com')],
      {
        subject: 'x',
        attendees: [
          'c@gmail.com',
          'd@gmail.com',
          { email: 'room1@corp.com', type: 'resource' },
        ],
      },
      { notified: 5, external: 4 },
    ],
    [
      'nobody added or removed',
      [person('a@corp.com'), person('b@gmail.com')],
      { subject: 'x' },
      { notified: 2, external: 1 },
    ],
    [
      'a room dropped',
      [person('a@corp.com'), room('room1@corp.com')],
      { subject: 'x', attendees: ['a@corp.com'] },
      { notified: 2, external: 0 },
    ],
    [
      'attendees only: one added, one removed',
      [person('a@corp.com'), person('b@gmail.com')],
      { attendees: ['a@corp.com', 'c@gmail.com'] },
      { notified: 2, external: 2 },
    ],
    [
      'every attendee removed',
      [person('a@corp.com'), person('b@gmail.com')],
      { subject: 'x', attendees: [] },
      { notified: 2, external: 1 },
    ],
    [
      'only rooms left',
      [room('room1@corp.com')],
      { subject: 'x' },
      { notified: 1, external: 0 },
    ],
  ])('%s', async (_name, attendees, change, expected) => {
    mockEvent(attendees);

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      ...change,
      dryRun: true,
    });

    expect(result._meta).toMatchObject(expected);
    expect(headline(result)).toEqual(expected);
  });

  test('the headline says what the total is made of', async () => {
    mockEvent([person('a@gmail.com'), person('b@gmail.com')]);

    const result = await handleUpdateEvent({
      eventId: 'evt_1',
      subject: 'x',
      attendees: ['a@gmail.com', 'fake.person@example.com'],
      dryRun: true,
    });

    expect(result.content[0].text).toContain(
      'emails 3 recipients (3 external): 2 attendees, 1 removed (sent a cancellation)'
    );
  });
});
