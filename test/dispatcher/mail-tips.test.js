/** Mail tips as seen by the caller, including shared mailbox checks (#575). */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox('send');

const dispatch = createRequestHandler(TOOLS);
const call = (name, args) =>
  dispatch({ method: 'tools/call', params: { name, arguments: args }, id: 1 });
const to = 'group@example.com';
const message = { to, subject: 'Hi', body: 'Hello', checkRecipients: true };
const shared = { ...message, sharedMailbox: 'team@example.com' };
const prefix = 'users/team@example.com';
const paths = () => callGraphAPI.mock.calls.map(([, , path]) => path);
const tip = (fields) => ({ emailAddress: { address: to }, ...fields });

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockImplementation((_token, _method, path) =>
    Promise.resolve(path.endsWith('/messages') ? { id: 'draft-1' } : {})
  );
});

describe('group sizes', () => {
  test.each([
    [{ totalMemberCount: 50 }, '50 total (external count not given)'],
    [{ externalMemberCount: 3 }, '3 external'],
    [{ totalMemberCount: 50, externalMemberCount: 3 }, '50 total (3 external)'],
    [{ totalMemberCount: 50, externalMemberCount: 0 }, '50 total (0 external)'],
    [{ totalMemberCount: 0, externalMemberCount: 3 }, '0 total (3 external)'],
    [{ totalMemberCount: -1, externalMemberCount: 3 }, '3 external'],
  ])('shows only the counts given in %j', async (fields, expected) => {
    callGraphAPI.mockResolvedValue({ value: [tip(fields)] });
    const result = await call('get-mail-tips', {
      recipients: to,
      tipTypes: Object.keys(fields).join(','),
    });
    expect(result.content[0].text).toContain(`*Group members*: ${expected}\n`);
    expect(result.content[0].text).not.toContain('undefined');
  });

  test.each([
    { totalMemberCount: 0, externalMemberCount: 0 },
    { totalMemberCount: 0 },
    { externalMemberCount: 0 },
  ])('omits the group line without a positive count in %j', async (fields) => {
    callGraphAPI.mockResolvedValue({ value: [tip(fields)] });
    const result = await call('get-mail-tips', { recipients: to });
    expect(result.content[0].text).not.toContain('Group members');
    expect(result.content[0].text).toContain('No issues detected');
    expect(result._meta).toMatchObject({ allEmpty: true, issues: [] });
  });

  test.each([NaN, -1, null])(
    'does not report or flag an invalid count of %s',
    async (count) => {
      callGraphAPI.mockResolvedValue({
        value: [tip({ totalMemberCount: 50, externalMemberCount: count })],
      });
      const result = await call('get-mail-tips', { recipients: to });
      expect(result.content[0].text).toContain(
        '50 total (external count not given)'
      );
      expect(result._meta.issues).toEqual([]);
    }
  );

  test.each(['3', Infinity])(
    'a positive but unusable count (%s) still blocks a send',
    async (externalMemberCount) => {
      callGraphAPI.mockResolvedValue({
        value: [tip({ externalMemberCount })],
      });
      const result = await call('send-email', message);
      expect(result.isError).toBe(true);
      expect(paths()).toEqual(['me/getMailTips']);
      expect(result.content[0].text).toContain('group with external members');
      const tips = await call('get-mail-tips', { recipients: to });
      expect(tips._meta.issues).toEqual([
        { address: to, type: 'externalMembers' },
      ]);
      expect(tips.content[0].text).toContain('Group has external members');
      expect(tips.content[0].text).not.toMatch(
        /Group members\*|3 external|Infinity|undefined/
      );
    }
  );

  test('a valid total stays visible alongside an unnumbered external warning', async () => {
    callGraphAPI.mockResolvedValueOnce({
      value: [tip({ totalMemberCount: 50, externalMemberCount: '3' })],
    });
    const result = await call('draft', { ...message, action: 'create' });
    expect(result.content[0].text).toContain('50 total');
    expect(result.content[0].text).toContain('Group has external members');
    expect(result.content[0].text).not.toContain('3 external');
    expect(result._meta.mailTips.issues).toEqual([
      { address: to, type: 'externalMembers' },
    ]);
  });

  test('an external count alone blocks sending and warns on draft creation', async () => {
    const tips = { value: [tip({ externalMemberCount: 3 })] };
    callGraphAPI.mockResolvedValueOnce(tips).mockResolvedValueOnce(tips);
    const send = await call('send-email', message);
    expect(send.isError).toBe(true);
    expect(send.content[0].text).toContain('group with external members');
    const draft = await call('draft', { ...message, action: 'create' });
    expect(draft._meta.mailTips.issues).toEqual([
      { address: to, type: 'externalMembers' },
    ]);
    for (const result of [send, draft]) {
      expect(result.content[0].text).toContain('*Group members*: 3 external');
      expect(result.content[0].text).not.toContain('undefined');
    }
  });
});

describe('automatic replies', () => {
  const start = '2026-12-10T18:00:00';
  const end = '2027-01-05T07:00:00';
  const schedule = async (times) => {
    callGraphAPI.mockResolvedValue({
      value: [tip({ automaticReplies: { message: 'Away', ...times } })],
    });
    const result = await call('get-mail-tips', { recipients: to });
    return result.content[0].text;
  };

  test('keeps the original time and zone at each end', async () => {
    const text = await schedule({
      scheduledStartTime: {
        dateTime: start,
        timeZone: 'Pacific Standard Time',
      },
      scheduledEndTime: { dateTime: end, timeZone: 'UTC' },
    });
    expect(text).toContain(`${start} (Pacific Standard Time) → ${end} (UTC)`);
  });

  test('labels a lone start with no zone', async () => {
    const text = await schedule({ scheduledStartTime: { dateTime: start } });
    expect(text).toContain(`${start} (time zone not given)`);
    expect(text).not.toContain('→');
  });

  test('keeps the zone of a lone end on one line as text', async () => {
    const text = await schedule({
      scheduledEndTime: { dateTime: end, timeZone: 'UTC\n<tag>' },
    });
    expect(text).toContain(`${end} (UTC &lt;tag>)`);
    expect(text).not.toContain('→');
  });
});

describe('empty mail tips', () => {
  const unchecked = { address: to, type: 'notChecked' };
  const personal = /M365-only|personal Outlook\.com/;

  test('a shared send needs acknowledgement and flags each address once', async () => {
    const args = { ...shared, cc: 'GROUP@example.com', bcc: 'bob@example.com' };
    callGraphAPI.mockResolvedValue({ value: [] });
    const refused = await call('send-email', args);
    expect(paths()).toEqual([`${prefix}/getMailTips`]);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('acknowledgeWarnings: true');
    expect(refused.content[0].text).not.toMatch(personal);

    const sent = await call('send-email', {
      ...args,
      acknowledgeWarnings: true,
    });
    expect(sent.isError).toBeUndefined();
    expect(paths()).toEqual([
      `${prefix}/getMailTips`,
      `${prefix}/getMailTips`,
      `${prefix}/sendMail`,
    ]);
    expect(sent.content[0].text).toContain('2 acknowledged warning');
    expect(sent.content[0].text).not.toMatch(personal);
    expect(sent._meta.mailTips).toEqual({
      recipientCount: 0,
      allEmpty: false,
      warningCount: 2,
      issues: [
        { address: 'GROUP@example.com', type: 'notChecked' },
        { address: 'bob@example.com', type: 'notChecked' },
      ],
    });
  });

  test('a shared preview explains why the real send would stop', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });
    const result = await call('send-email', { ...shared, dryRun: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(
      'a real send would be refused until acknowledgeWarnings: true'
    );
    expect(result._meta.mailTips.issues).toEqual([unchecked]);
    expect(paths()).toEqual([`${prefix}/getMailTips`]);
  });

  test('a shared draft is saved with the warning', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const result = await call('draft', { ...shared, action: 'create' });
    expect(paths()).toEqual([`${prefix}/getMailTips`, `${prefix}/messages`]);
    expect(result.content[0].text).toContain('Draft created');
    expect(result.content[0].text).toContain('**Not checked**: 1');
    expect(result.content[0].text).not.toMatch(personal);
    expect(result._meta.mailTips.issues).toEqual([unchecked]);
  });

  test('a shared check counts an empty entry but flags the missing recipient', async () => {
    callGraphAPI.mockResolvedValue({
      value: [tip({ recipientScope: 'none' })],
    });
    const result = await call('send-email', {
      ...shared,
      cc: 'bob@example.com',
    });
    expect(result.isError).toBe(true);
    expect(paths()).toEqual([`${prefix}/getMailTips`]);
    expect(result.content[0].text).toContain('**Recipients checked**: 1');
    expect(result.content[0].text).toContain('**Not checked**: 1');
    expect(result.content[0].text).toContain(
      'bob@example.com: could not be checked'
    );
    expect(result.content[0].text).not.toMatch(personal);
  });

  test('a shared check with an entry for everyone needs no acknowledgement', async () => {
    callGraphAPI.mockResolvedValue({ value: [tip({})] });
    const result = await call('send-email', shared);
    expect(paths()).toEqual([`${prefix}/getMailTips`, `${prefix}/sendMail`]);
    expect(result._meta.mailTips.issues).toEqual([]);
    expect(result.content[0].text).not.toMatch(personal);
  });

  test('an empty answer still lets a personal send through with the original note', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });
    const tips = await call('get-mail-tips', { recipients: to });
    const sent = await call('send-email', message);
    expect(paths()).toEqual([
      'me/getMailTips',
      'me/getMailTips',
      'me/sendMail',
    ]);
    expect(tips.content[0].text).toContain('personal Outlook.com');
    expect(sent.content[0].text.endsWith(tips.content[0].text)).toBe(true);
    expect(sent._meta.mailTips).toEqual(tips._meta);
    expect(tips._meta).toEqual({
      recipientCount: 0,
      warningCount: 0,
      allEmpty: true,
      issues: [],
    });
  });
});
