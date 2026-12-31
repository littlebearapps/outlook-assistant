const {
  handleGetMailboxSettings,
  handleGetAutomaticReplies,
  handleSetAutomaticReplies,
  handleGetWorkingHours,
  handleSetWorkingHours,
  settingsTools,
} = require('../../settings');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const mockAccessToken = 'test_token';

// Schedule times render in the configured display timezone (#304), so build
// the expected local text the same way rather than hard-coding Melbourne.
const { DEFAULT_TIMEZONE } = require('../../config');
const { formatLocal } = require('../../calendar/list');
const local = (utc) => `${utc} (${formatLocal(utc, DEFAULT_TIMEZONE)})`;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('handleGetMailboxSettings', () => {
  const mockSettings = {
    language: { locale: 'en-AU', displayName: 'English (Australia)' },
    timeZone: 'AUS Eastern Standard Time',
    dateFormat: 'dd/MM/yyyy',
    timeFormat: 'h:mm tt',
    workingHours: {
      startTime: '09:00:00.0000000',
      endTime: '17:00:00.0000000',
      daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      timeZone: { name: 'AUS Eastern Standard Time' },
    },
    automaticRepliesSetting: {
      status: 'disabled',
    },
    delegateMeetingMessageDeliveryOptions:
      'sendToDelegateAndInformationToPrincipal',
  };

  it('should return all settings by default', async () => {
    callGraphAPI.mockResolvedValue(mockSettings);

    const result = await handleGetMailboxSettings({});

    expect(result.content[0].text).toContain('Mailbox Settings');
    expect(result.content[0].text).toContain('en-AU');
    expect(result.content[0].text).toContain('AUS Eastern Standard Time');
    expect(result.content[0].text).toContain('dd/MM/yyyy');
    expect(result._meta.settings).toEqual(mockSettings);
  });

  it('should return specific section when requested', async () => {
    callGraphAPI.mockResolvedValue({
      locale: 'en-AU',
      displayName: 'English (Australia)',
    });

    const result = await handleGetMailboxSettings({ section: 'language' });

    expect(result.content[0].text).toContain('Language');
    expect(result.content[0].text).toContain('en-AU');
    // Should be formatted, not raw JSON
    expect(result.content[0].text).not.toContain('```json');
  });

  it('should format workingHours section', async () => {
    callGraphAPI.mockResolvedValue({
      startTime: '09:00:00.0000000',
      endTime: '17:00:00.0000000',
      daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      timeZone: { name: 'AUS Eastern Standard Time' },
    });

    const result = await handleGetMailboxSettings({
      section: 'workingHours',
    });

    expect(result.content[0].text).toContain('09:00');
    expect(result.content[0].text).toContain('17:00');
    expect(result.content[0].text).not.toContain('```json');
  });

  it('should format automaticRepliesSetting section', async () => {
    callGraphAPI.mockResolvedValue({
      status: 'disabled',
    });

    const result = await handleGetMailboxSettings({
      section: 'automaticRepliesSetting',
    });

    expect(result.content[0].text).toContain('Disabled');
    expect(result.content[0].text).not.toContain('```json');
  });

  it('should format timeZone section from Graph API object response', async () => {
    // Graph API returns { value: "timezone string" } for scalar properties
    callGraphAPI.mockResolvedValue({
      '@odata.context':
        "https://graph.microsoft.com/v1.0/$metadata#users('user-id')/mailboxSettings/timeZone",
      value: 'AUS Eastern Standard Time',
    });

    const result = await handleGetMailboxSettings({ section: 'timeZone' });

    expect(result.content[0].text).toContain('AUS Eastern Standard Time');
    expect(result.content[0].text).not.toContain('[object Object]');
    expect(result.content[0].text).not.toContain('```json');
  });

  it('should format timeZone section from plain string response', async () => {
    // Backwards compatibility: handle plain string response
    callGraphAPI.mockResolvedValue('AUS Eastern Standard Time');

    const result = await handleGetMailboxSettings({ section: 'timeZone' });

    expect(result.content[0].text).toContain('AUS Eastern Standard Time');
    expect(result.content[0].text).not.toContain('```json');
  });

  it('should treat section "all" same as no section', async () => {
    callGraphAPI.mockResolvedValue(mockSettings);

    const result = await handleGetMailboxSettings({ section: 'all' });

    expect(result.content[0].text).toContain('Mailbox Settings');
    expect(result.content[0].text).toContain('Language');
  });

  it('should format working hours in all settings', async () => {
    callGraphAPI.mockResolvedValue(mockSettings);

    const result = await handleGetMailboxSettings({});

    expect(result.content[0].text).toContain('Working Hours');
    expect(result.content[0].text).toContain('09:00');
    expect(result.content[0].text).toContain('17:00');
  });

  it('should format automatic replies in all settings', async () => {
    callGraphAPI.mockResolvedValue({
      ...mockSettings,
      automaticRepliesSetting: {
        status: 'alwaysEnabled',
        internalReplyMessage: 'I am out of office',
        externalReplyMessage: 'External reply',
        externalAudience: 'all',
      },
    });

    const result = await handleGetMailboxSettings({});

    expect(result.content[0].text).toContain('Automatic Replies');
    expect(result.content[0].text).toContain('Always Enabled');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetMailboxSettings({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleGetMailboxSettings({});

    expect(result.content[0].text).toMatch(
      /^Error getting mailbox settings \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleGetAutomaticReplies', () => {
  it('should return auto-reply settings when disabled', async () => {
    callGraphAPI.mockResolvedValue({ status: 'disabled' });

    const result = await handleGetAutomaticReplies({});

    expect(result.content[0].text).toContain('Automatic Replies');
    expect(result.content[0].text).toContain('Disabled');
    expect(result._meta.settings.status).toBe('disabled');
  });

  it('should return auto-reply settings when always enabled', async () => {
    callGraphAPI.mockResolvedValue({
      status: 'alwaysEnabled',
      internalReplyMessage: 'Out of office',
      externalReplyMessage: 'Away from desk',
      externalAudience: 'all',
    });

    const result = await handleGetAutomaticReplies({});

    expect(result.content[0].text).toContain('Always Enabled');
    expect(result.content[0].text).toContain('Out of office');
    expect(result.content[0].text).toContain('Away from desk');
  });

  it('should return scheduled auto-reply settings', async () => {
    callGraphAPI.mockResolvedValue({
      status: 'scheduled',
      scheduledStartDateTime: {
        dateTime: '2024-12-20T00:00:00Z',
      },
      scheduledEndDateTime: {
        dateTime: '2024-12-31T23:59:59Z',
      },
      internalReplyMessage: 'On holiday',
      externalAudience: 'contactsOnly',
    });

    const result = await handleGetAutomaticReplies({});

    expect(result.content[0].text).toContain('Scheduled');
    expect(result.content[0].text).toContain('On holiday');
    expect(result.content[0].text).toContain('contactsOnly');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetAutomaticReplies({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleGetAutomaticReplies({});

    expect(result.content[0].text).toMatch(
      /^Error getting automatic replies \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleSetAutomaticReplies', () => {
  it('should disable auto-replies', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({ status: 'disabled' }); // GET updated

    const result = await handleSetAutomaticReplies({ enabled: false });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('Disabled');
  });

  it('should enable auto-replies always', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        status: 'alwaysEnabled',
        internalReplyMessage: 'I am away',
      }); // GET updated

    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'I am away',
    });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('Always Enabled');
  });

  it('should set scheduled auto-replies', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        status: 'scheduled',
        scheduledStartDateTime: {
          dateTime: '2024-12-20T00:00:00.000Z',
        },
        scheduledEndDateTime: {
          dateTime: '2024-12-31T23:59:59.000Z',
        },
      }); // GET updated

    const result = await handleSetAutomaticReplies({
      startDateTime: '2024-12-20T00:00:00Z',
      endDateTime: '2024-12-31T23:59:59Z',
    });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('Scheduled');
  });

  it('should warn when enabling without messages and no existing messages', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        status: 'alwaysEnabled',
        internalReplyMessage: '',
        externalReplyMessage: '',
      }); // GET updated — no messages

    const result = await handleSetAutomaticReplies({ enabled: true });

    expect(result.content[0].text).toContain('Warning');
    expect(result.content[0].text).toContain('no message configured');
  });

  it('should note when reusing previously configured message', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        status: 'alwaysEnabled',
        internalReplyMessage: 'I am out of office until Monday',
      }); // GET updated — has existing message

    const result = await handleSetAutomaticReplies({ enabled: true });

    expect(result.content[0].text).toContain('Note');
    expect(result.content[0].text).toContain('previously configured');
    expect(result.content[0].text).toContain('I am out of office');
  });

  it('should not warn when messages are provided', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        status: 'alwaysEnabled',
        internalReplyMessage: 'New message',
      }); // GET updated

    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'New message',
    });

    expect(result.content[0].text).not.toContain('Warning');
    expect(result.content[0].text).not.toContain(
      'previously configured message'
    );
  });

  it('should clear schedule timestamps when disabling (F-6)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({ status: 'disabled' }); // GET updated

    await handleSetAutomaticReplies({ enabled: false });

    const patchBody = callGraphAPI.mock.calls[0][3].automaticRepliesSetting;
    expect(patchBody.status).toBe('disabled');
    // F-6: Without explicitly clearing the scheduled timestamps Graph
    // can leave status stuck at 'scheduled'. Send the unix epoch.
    expect(patchBody.scheduledStartDateTime.dateTime).toBe(
      '1970-01-01T00:00:00.000'
    );
    expect(patchBody.scheduledEndDateTime.dateTime).toBe(
      '1970-01-01T00:00:00.000'
    );
  });

  it('should warn when Graph applies a different status than requested (F-7)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({ status: 'disabled' }); // GET — Graph silently coerced

    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'OOO',
    });

    expect(result.content[0].text).toMatch(/Warning/);
    expect(result.content[0].text).toMatch(/Requested status `alwaysEnabled`/);
    expect(result.content[0].text).toMatch(/Graph applied `disabled`/);
    expect(result.content[0].text).toMatch(
      /Some personal Outlook\.com accounts turn `enabled: true` alone off/
    );
  });

  it('should clarify when only non-status fields were updated (F-4)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({ status: 'disabled' }); // GET

    const result = await handleSetAutomaticReplies({
      externalAudience: 'none',
    });

    // Should NOT claim 'Automatic replies updated!' which implies a state flip
    expect(result.content[0].text).not.toMatch(/^Automatic replies updated!/);
    expect(result.content[0].text).toMatch(/No status change applied/);
    expect(result.content[0].text).toMatch(/externalAudience/);
  });

  it('should refuse to PATCH when no settings provided', async () => {
    const result = await handleSetAutomaticReplies({});

    expect(result.content[0].text).toMatch(
      /No automatic-reply settings were provided/
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should reject invalid externalAudience', async () => {
    const result = await handleSetAutomaticReplies({
      externalAudience: 'invalid',
    });

    expect(result.content[0].text).toContain(
      "externalAudience must be 'none', 'contactsOnly', or 'all'"
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSetAutomaticReplies({ enabled: false });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleSetAutomaticReplies({ enabled: true });

    expect(result.content[0].text).toMatch(
      /^Error setting automatic replies \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleGetWorkingHours', () => {
  it('should return working hours', async () => {
    callGraphAPI.mockResolvedValue({
      startTime: '09:00:00.0000000',
      endTime: '17:00:00.0000000',
      daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      timeZone: { name: 'AUS Eastern Standard Time' },
    });

    const result = await handleGetWorkingHours({});

    expect(result.content[0].text).toContain('Working Hours');
    expect(result.content[0].text).toContain('09:00');
    expect(result.content[0].text).toContain('17:00');
    expect(result.content[0].text).toContain('Monday');
    expect(result._meta.settings).toBeDefined();
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetWorkingHours({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleGetWorkingHours({});

    expect(result.content[0].text).toMatch(
      /^Error getting working hours \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleSetWorkingHours', () => {
  const currentHours = {
    startTime: '09:00:00.0000000',
    endTime: '17:00:00.0000000',
    daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    timeZone: { name: 'AUS Eastern Standard Time' },
  };

  it('should update start and end time', async () => {
    callGraphAPI
      .mockResolvedValueOnce(currentHours) // GET current
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        ...currentHours,
        startTime: '08:00:00.0000000',
        endTime: '16:00:00.0000000',
      }); // GET updated

    const result = await handleSetWorkingHours({
      startTime: '08:00',
      endTime: '16:00',
    });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('08:00');
  });

  it('should update days of week', async () => {
    callGraphAPI
      .mockResolvedValueOnce(currentHours) // GET current
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        ...currentHours,
        daysOfWeek: ['monday', 'wednesday', 'friday'],
      }); // GET updated

    const result = await handleSetWorkingHours({
      daysOfWeek: ['Monday', 'Wednesday', 'Friday'],
    });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('Monday');
  });

  it('should update timezone', async () => {
    callGraphAPI
      .mockResolvedValueOnce(currentHours) // GET current
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        ...currentHours,
        timeZone: { name: 'Pacific Standard Time' },
      }); // GET updated

    const result = await handleSetWorkingHours({
      timeZone: 'Pacific Standard Time',
    });

    expect(result.content[0].text).toContain('updated');
    expect(result.content[0].text).toContain('Pacific Standard Time');
  });

  it('should require at least one parameter', async () => {
    const result = await handleSetWorkingHours({});

    expect(result.content[0].text).toContain(
      'At least one of startTime, endTime, daysOfWeek, or timeZone is required'
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should validate startTime format', async () => {
    const result = await handleSetWorkingHours({ startTime: 'invalid' });

    expect(result.content[0].text).toContain('HH:MM or HH:MM:SS format');
  });

  it('should validate endTime format', async () => {
    const result = await handleSetWorkingHours({ endTime: '25:00' });

    expect(result.content[0].text).toContain('HH:MM or HH:MM:SS format');
  });

  it('should validate days of week', async () => {
    const result = await handleSetWorkingHours({
      daysOfWeek: ['monday', 'funday'],
    });

    expect(result.content[0].text).toContain('Invalid days');
    expect(result.content[0].text).toContain('funday');
    expect(result.content[0].text).toMatch(/^Next step: .*daysOfWeek/m);
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSetWorkingHours({ startTime: '09:00' });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleSetWorkingHours({ startTime: '09:00' });

    expect(result.content[0].text).toMatch(
      /^Error setting working hours \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

// #274: set-auto-replies dryRun reads the current setting but never PATCHes,
// and says who would get a reply, when, and how long each message is.
describe('set-auto-replies dryRun', () => {
  const CURRENT = {
    status: 'disabled',
    externalAudience: 'contactsOnly',
    internalReplyMessage: 'Old internal message',
    externalReplyMessage: '',
  };

  const writeCalls = () =>
    callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

  beforeEach(() => {
    callGraphAPI.mockResolvedValue(CURRENT);
  });

  it('previews a schedule with the audiences and message lengths', async () => {
    const result = await handleSetAutomaticReplies({
      startDateTime: '2026-12-20T00:00:00Z',
      endDateTime: '2027-01-05T00:00:00Z',
      internalReplyMessage: "I'm away until 5 January.",
      externalReplyMessage: 'Thanks for your email. I am away until 5 January.',
      externalAudience: 'all',
      dryRun: true,
    });

    expect(writeCalls()).toEqual([]);
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/mailboxSettings/automaticRepliesSetting'
    );
    const text = result.content[0].text;
    expect(text).toMatch(/^DRY RUN — nothing was changed\./);
    expect(text).toContain(
      `Status: scheduled, from ${local('2026-12-20T00:00:00.000Z')} to ${local('2027-01-05T00:00:00.000Z')}.`
    );
    expect(text).toContain(
      "Internal senders (your organisation): get a 25-character reply: `I'm away until 5 January.`"
    );
    expect(text).toContain(
      'External senders: all external senders (externalAudience=all) get a 49-character reply'
    );
    expect(result._meta).toMatchObject({ dryRun: true });
    expect(result._meta.settings.externalAudience).toBe('all');
  });

  it('fills in unchanged fields from the current setting', async () => {
    const result = await handleSetAutomaticReplies({
      enabled: true,
      dryRun: true,
    });

    const text = result.content[0].text;
    expect(writeCalls()).toEqual([]);
    expect(text).toContain('Status: on now, with no end date (alwaysEnabled).');
    expect(text).toContain(
      'get a 20-character reply (unchanged): `Old internal message`'
    );
    expect(text).toContain(
      'External senders: only senders in your contacts (externalAudience=contactsOnly; unchanged) — no reply message is set (unchanged)'
    );
    expect(text).toMatch(/Outlook\.com may not send them/);
  });

  it('says nobody outside gets a reply when externalAudience is none', async () => {
    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'Away',
      externalAudience: 'none',
      dryRun: true,
    });

    expect(result.content[0].text).toContain(
      'External senders: nobody (externalAudience=none).'
    );
  });

  it('names a new external message that nobody gets while replies are on', async () => {
    const result = await handleSetAutomaticReplies({
      enabled: true,
      externalReplyMessage: 'Away',
      externalAudience: 'none',
      dryRun: true,
    });

    expect(result.content[0].text).toContain(
      'External senders: nobody (externalAudience=none).\nExternal reply message, saved but not sent while externalAudience=none: 4 characters: `Away`'
    );
  });

  it('previews switching replies off', async () => {
    callGraphAPI.mockResolvedValue({ ...CURRENT, status: 'alwaysEnabled' });

    const result = await handleSetAutomaticReplies({
      enabled: false,
      dryRun: true,
    });

    expect(writeCalls()).toEqual([]);
    expect(result.content[0].text).toContain(
      'Status: off (disabled). Nobody gets an automatic reply.'
    );
  });

  // The call saves these even though replies go off, so the preview lists
  // them; nothing the call leaves alone is listed.
  const ALSO_SAVED = 'Also saved, for when replies are next on:';
  const INTERNAL = 'Internal senders (your organisation):';
  it.each([
    [
      'a new internal message',
      { internalReplyMessage: 'Away' },
      [`${INTERNAL} get a 4-character reply: \`Away\``],
    ],
    [
      'a cleared internal message',
      { internalReplyMessage: '' },
      [`${INTERNAL} — no reply message is set`],
    ],
    [
      'a new external message',
      { externalReplyMessage: 'x'.repeat(150) },
      [
        `External senders: only senders in your contacts (externalAudience=contactsOnly; unchanged) get a 150-character reply: \`${'x'.repeat(100)}…\``,
      ],
    ],
    [
      'a new audience',
      { externalAudience: 'all' },
      [
        'External senders: all external senders (externalAudience=all) — no reply message is set (unchanged)',
      ],
    ],
    [
      'a new external message nobody gets',
      { externalReplyMessage: 'Away', externalAudience: 'none' },
      [
        'External senders: nobody (externalAudience=none).',
        'External reply message, saved but not sent while externalAudience=none: 4 characters: `Away`',
      ],
    ],
    [
      'a cleared external message nobody gets',
      { externalReplyMessage: '', externalAudience: 'none' },
      [
        'External senders: nobody (externalAudience=none).',
        'External reply message, saved but not sent while externalAudience=none: empty',
      ],
    ],
    ['nothing else', {}, null],
  ])('previews switching replies off with %s', async (_label, args, lines) => {
    // With and without `enabled`: replies are off already, and stay off.
    for (const [enabled, tag] of [
      [false, ''],
      [undefined, ' (unchanged)'],
    ]) {
      if (enabled === undefined && !lines) continue;
      const result = await handleSetAutomaticReplies({
        enabled,
        ...args,
        dryRun: true,
      });
      const [, ...shown] = result.content[0].text.split('\n').filter(Boolean);
      expect(shown).toEqual([
        `Status: off (disabled)${tag}. Nobody gets an automatic reply.`,
        ...(lines ? [ALSO_SAVED, ...lines] : []),
      ]);
    }
    expect(writeCalls()).toEqual([]);
  });

  it('still validates externalAudience on a dry run', async () => {
    const result = await handleSetAutomaticReplies({
      enabled: true,
      externalAudience: 'everyone',
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('still refuses a call with nothing to change', async () => {
    const result = await handleSetAutomaticReplies({ dryRun: true });

    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('dryRun reaches the handler through the tool and is described', async () => {
    const tool = settingsTools.find((t) => t.name === 'mailbox-settings');
    const { dryRun } = tool.inputSchema.properties;
    expect(dryRun.type).toBe('boolean');
    expect(dryRun.description).toMatch(/^Preview only/);

    const result = await tool.handler({
      action: 'set-auto-replies',
      enabled: false,
      dryRun: true,
    });
    expect(writeCalls()).toEqual([]);
    expect(result.content[0].text).toMatch(/^DRY RUN/);
  });
});

// #304: the schedule was a bare UTC time in the host's locale (US order, no
// zone), so 5 Oct 12:45 pm AEDT read as "10/5/2026, 1:45:00 AM".
describe('scheduled auto-reply times (#304)', () => {
  test('show the UTC instant plus a labelled local time', async () => {
    callGraphAPI.mockResolvedValue({
      status: 'scheduled',
      scheduledStartDateTime: {
        dateTime: '2026-10-05T01:45:00.0000000',
        timeZone: 'UTC',
      },
      scheduledEndDateTime: {
        dateTime: '2026-10-05T02:00:00.0000000',
        timeZone: 'UTC',
      },
      externalAudience: 'all',
    });

    const result = await handleGetMailboxSettings({
      section: 'automaticRepliesSetting',
    });
    const text = result.content[0].text;

    expect(text).toContain(
      `**Scheduled Start**: ${local('2026-10-05T01:45:00.000Z')}`
    );
    expect(text).toContain(
      `**Scheduled End**: ${local('2026-10-05T02:00:00.000Z')}`
    );
    expect(text).not.toMatch(/10\/5\/2026/);
  });

  test('a zone that cannot be converted is shown as given', async () => {
    callGraphAPI.mockResolvedValue({
      status: 'scheduled',
      scheduledStartDateTime: {
        dateTime: '2026-10-05T12:45:00.0000000',
        timeZone: 'AUS Eastern Standard Time',
      },
    });

    const result = await handleGetMailboxSettings({
      section: 'automaticRepliesSetting',
    });

    expect(result.content[0].text).toContain(
      '**Scheduled Start**: 2026-10-05T12:45:00.0000000 (AUS Eastern Standard Time)'
    );
  });
});

describe('personal-account delivery note and schedule display (#305)', () => {
  const SCHEDULE = {
    scheduledStartDateTime: {
      dateTime: '2026-11-02T01:00:00.0000000',
      timeZone: 'UTC',
    },
    scheduledEndDateTime: {
      dateTime: '2026-11-03T01:00:00.0000000',
      timeZone: 'UTC',
    },
  };
  const NOTE = /Outlook\.com may not send them/;

  it('shows no schedule for alwaysEnabled (Graph keeps stale defaults)', async () => {
    callGraphAPI.mockResolvedValueOnce({}).mockResolvedValueOnce({
      status: 'alwaysEnabled',
      internalReplyMessage: 'Away',
      ...SCHEDULE,
    });
    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'Away',
    });
    expect(result.content[0].text).toContain('Always Enabled');
    expect(result.content[0].text).not.toContain('Scheduled Start');
  });

  it.each([
    ['alwaysEnabled', { enabled: true, internalReplyMessage: 'Away' }],
    [
      'scheduled',
      {
        startDateTime: '2026-11-02T01:00:00Z',
        endDateTime: '2026-11-03T01:00:00Z',
        internalReplyMessage: 'Away',
      },
    ],
  ])(
    'a real %s change carries the personal-account delivery note',
    async (status, args) => {
      callGraphAPI.mockResolvedValueOnce({}).mockResolvedValueOnce({
        status,
        internalReplyMessage: 'Away',
        ...SCHEDULE,
      });
      const result = await handleSetAutomaticReplies(args);
      expect(result.content[0].text).toMatch(NOTE);
      expect(result.content[0].text).toMatch(/Outlook on the web/);
    }
  );

  it('turning replies off carries no note', async () => {
    callGraphAPI
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ status: 'disabled' });
    const result = await handleSetAutomaticReplies({ enabled: false });
    expect(result.content[0].text).not.toMatch(NOTE);
  });

  it('the dry run carries the note, and no longer says enabled alone is unsupported', async () => {
    callGraphAPI.mockResolvedValueOnce({ status: 'disabled' });
    const result = await handleSetAutomaticReplies({
      enabled: true,
      internalReplyMessage: 'Away',
      dryRun: true,
    });
    const text = result.content[0].text;
    expect(text).toMatch(NOTE);
    expect(text).not.toMatch(/only support scheduled/);
  });
});

describe('_meta carries no @odata keys (#376)', () => {
  const ctx = {
    '@odata.context':
      "https://graph.microsoft.com/v1.0/$metadata#users('me%40example.com')/mailboxSettings",
  };
  const hasOData = (value) => JSON.stringify(value).includes('@odata');

  it('get', async () => {
    callGraphAPI.mockResolvedValue({
      ...ctx,
      timeZone: 'UTC',
      automaticRepliesSetting: { ...ctx, status: 'disabled' },
    });
    const result = await handleGetMailboxSettings({});
    expect(result._meta.settings.timeZone).toBe('UTC');
    expect(hasOData(result._meta)).toBe(false);
  });

  it('get-auto-replies and get-working-hours', async () => {
    callGraphAPI.mockResolvedValue({ ...ctx, status: 'disabled' });
    expect(hasOData((await handleGetAutomaticReplies())._meta)).toBe(false);
    callGraphAPI.mockResolvedValue({
      ...ctx,
      startTime: '09:00:00.0000000',
      endTime: '17:00:00.0000000',
      daysOfWeek: ['monday'],
      timeZone: { name: 'UTC' },
    });
    expect(hasOData((await handleGetWorkingHours())._meta)).toBe(false);
  });

  it('set-auto-replies', async () => {
    callGraphAPI
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ ...ctx, status: 'disabled' });
    const result = await handleSetAutomaticReplies({ enabled: false });
    expect(result._meta.settings.status).toBe('disabled');
    expect(hasOData(result._meta)).toBe(false);
  });

  it('set-auto-replies dry run', async () => {
    callGraphAPI.mockResolvedValueOnce({ ...ctx, status: 'disabled' });
    const result = await handleSetAutomaticReplies({
      enabled: false,
      dryRun: true,
    });
    expect(hasOData(result._meta)).toBe(false);
  });
});
