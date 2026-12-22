const handleCreateEvent = require('../../calendar/create');
const { authRequiredError } = require('../../utils/tool-error');
const { DEFAULT_TIMEZONE } = require('../../config');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

describe('handleCreateEvent', () => {
  beforeEach(() => {
    // Reset mocks before each test
    callGraphAPI.mockClear();
    ensureAuthenticated.mockClear();
  });

  test('should use default timezone when no timezone is provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    const args = {
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    };

    await handleCreateEvent(args);

    expect(ensureAuthenticated).toHaveBeenCalledTimes(1);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    const callGraphAPIArgs = callGraphAPI.mock.calls[0][3]; // bodyContent is the 4th argument
    expect(callGraphAPIArgs.start.timeZone).toBe(DEFAULT_TIMEZONE);
    expect(callGraphAPIArgs.end.timeZone).toBe(DEFAULT_TIMEZONE);
  });

  test('should use specified timezone when provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    const specifiedTimeZone = 'Pacific Standard Time';
    const args = {
      subject: 'Test Event with Specific Timezone',
      start: { dateTime: '2024-03-10T10:00:00', timeZone: specifiedTimeZone },
      end: { dateTime: '2024-03-10T11:00:00', timeZone: specifiedTimeZone },
    };

    await handleCreateEvent(args);

    expect(ensureAuthenticated).toHaveBeenCalledTimes(1);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    const callGraphAPIArgs = callGraphAPI.mock.calls[0][3]; // bodyContent is the 4th argument
    expect(callGraphAPIArgs.start.timeZone).toBe(specifiedTimeZone);
    expect(callGraphAPIArgs.end.timeZone).toBe(specifiedTimeZone);
  });

  test('should use default timezone if only start timezone is provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    const specifiedTimeZone = 'Pacific Standard Time';
    const args = {
      subject: 'Test Event with Specific Start Timezone',
      start: { dateTime: '2024-03-10T10:00:00', timeZone: specifiedTimeZone },
      end: { dateTime: '2024-03-10T11:00:00' }, // No timezone for end
    };

    await handleCreateEvent(args);

    expect(ensureAuthenticated).toHaveBeenCalledTimes(1);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    const callGraphAPIArgs = callGraphAPI.mock.calls[0][3];
    expect(callGraphAPIArgs.start.timeZone).toBe(specifiedTimeZone);
    expect(callGraphAPIArgs.end.timeZone).toBe(DEFAULT_TIMEZONE);
  });

  test('should use default timezone if only end timezone is provided', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    const specifiedTimeZone = 'Pacific Standard Time';
    const args = {
      subject: 'Test Event with Specific End Timezone',
      start: { dateTime: '2024-03-10T10:00:00' }, // No timezone for start
      end: { dateTime: '2024-03-10T11:00:00', timeZone: specifiedTimeZone },
    };

    await handleCreateEvent(args);

    expect(ensureAuthenticated).toHaveBeenCalledTimes(1);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    const callGraphAPIArgs = callGraphAPI.mock.calls[0][3];
    expect(callGraphAPIArgs.start.timeZone).toBe(DEFAULT_TIMEZONE);
    expect(callGraphAPIArgs.end.timeZone).toBe(specifiedTimeZone);
  });

  test('should return error if subject is missing', async () => {
    const args = {
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    };

    const result = await handleCreateEvent(args);
    expect(result.content[0].text).toBe(
      'Subject, start, and end times are required to create an event.'
    );
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('should return error if start is missing', async () => {
    const args = {
      subject: 'Test Event',
      end: '2024-03-10T11:00:00',
    };

    const result = await handleCreateEvent(args);
    expect(result.content[0].text).toBe(
      'Subject, start, and end times are required to create an event.'
    );
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('should return error if end is missing', async () => {
    const args = {
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
    };

    const result = await handleCreateEvent(args);
    expect(result.content[0].text).toBe(
      'Subject, start, and end times are required to create an event.'
    );
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('should handle authentication error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));
    const args = {
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    };

    const result = await handleCreateEvent(args);
    expect(result.content[0].text).toBe(authRequiredError().content[0].text);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('plain string attendees are required (unchanged behaviour)', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    await handleCreateEvent({
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
      attendees: ['alice@example.com'],
    });

    expect(callGraphAPI.mock.calls[0][3].attendees).toEqual([
      { emailAddress: { address: 'alice@example.com' }, type: 'required' },
    ]);
  });

  test('accepts typed attendee objects, including a resource (#249)', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

    await handleCreateEvent({
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
      attendees: [
        'alice@example.com',
        { email: 'opt@example.com', type: 'optional' },
        { email: 'room@example.com', type: 'resource' },
        { email: 'bob@example.com' },
      ],
    });

    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(callGraphAPI.mock.calls[0][3].attendees).toEqual([
      { emailAddress: { address: 'alice@example.com' }, type: 'required' },
      { emailAddress: { address: 'opt@example.com' }, type: 'optional' },
      { emailAddress: { address: 'room@example.com' }, type: 'resource' },
      { emailAddress: { address: 'bob@example.com' }, type: 'required' },
    ]);
  });

  test('rejects an invalid attendee type before signing in (#249)', async () => {
    const result = await handleCreateEvent({
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
      attendees: [{ email: 'room@example.com', type: 'room' }],
    });

    expect(result.content[0].text).toMatch(/Invalid attendee/);
    expect(result.isError).toBe(true);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('should handle Graph API call error', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );
    const args = {
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    };

    const result = await handleCreateEvent(args);
    expect(result.content[0].text).toMatch(
      /^Error creating event \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
  // #408: only a failure that may have come after the booking says to
  // check list-events; a refusal says what to check instead.
  test.each([
    [500, 'InternalServerError', /check list-events/],
    [504, 'GatewayTimeout', /check list-events/],
    [400, 'ErrorInvalidRequest', /check the start and end/],
    [429, 'TooManyRequests', /wait a minute/],
  ])('a %i says the right next step', async (status, code, step) => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error(`API call failed with status ${status}: {}`), {
        status,
        graphCode: code,
      })
    );

    const result = await handleCreateEvent({
      subject: `Test Event ${status}`,
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    });

    expect(result.content[0].text).toMatch(step);
    if (status < 500) {
      expect(result.content[0].text).not.toContain('list-events for it');
    }
  });

  test('a network error says to check list-events before a retry', async () => {
    ensureAuthenticated.mockResolvedValue('dummy_access_token');
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('Network error during API call: reset'), {
        code: 'ECONNRESET',
      })
    );

    const result = await handleCreateEvent({
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    });

    expect(result.content[0].text).toMatch(/check list-events/);
  });

  // #280: Graph deduplicates event POSTs that share a transactionId, so a
  // retried create can't book (and invite people to) the meeting twice.
  describe('transactionId (#280)', () => {
    const UUID =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const args = {
      subject: 'Test Event',
      start: '2024-03-10T10:00:00',
      end: '2024-03-10T11:00:00',
    };

    test('sends a UUID transactionId with the POST', async () => {
      ensureAuthenticated.mockResolvedValue('dummy_access_token');
      callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

      await handleCreateEvent(args);

      const [, method, endpoint, body] = callGraphAPI.mock.calls[0];
      expect(method).toBe('POST');
      expect(endpoint).toBe('me/events');
      expect(body.transactionId).toMatch(UUID);
    });

    test('uses a new transactionId for every call', async () => {
      ensureAuthenticated.mockResolvedValue('dummy_access_token');
      callGraphAPI.mockResolvedValue({ id: 'test_event_id' });

      await handleCreateEvent(args);
      await handleCreateEvent(args);

      const ids = callGraphAPI.mock.calls.map(
        ([, , , body]) => body.transactionId
      );
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
    });

    test('a dry run makes no POST and carries no transactionId', async () => {
      const result = await handleCreateEvent({ ...args, dryRun: true });

      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(result._meta.event.transactionId).toBeUndefined();
    });
  });
});
