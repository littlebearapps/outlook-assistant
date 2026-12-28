/**
 * `bodyFormat` on create-event and manage-event update (#404). Event bodies
 * always went out as HTML, so plain text lost its line breaks and anything
 * after a `<`.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { calendarTools } = require('../../calendar');

const tool = (name) => calendarTools.find((t) => t.name === name).handler;
const TIMES = { start: '2026-01-01T09:00:00', end: '2026-01-01T10:00:00' };
const CALLS = {
  'create-event': (args) =>
    tool('create-event')({ subject: 'Plan', ...TIMES, ...args }),
  'manage-event update': (args) =>
    tool('manage-event')({ action: 'update', eventId: 'e-1', ...args }),
};

beforeEach(() => {
  callGraphAPI.mockReset().mockResolvedValue({
    id: 'e-1',
    subject: 'Plan',
    type: 'singleInstance',
    isOrganizer: true,
    isOnlineMeeting: false,
  });
  ensureAuthenticated.mockReset().mockResolvedValue('test_token');
});

function sentBody() {
  return callGraphAPI.mock.calls.find(([, m]) => m !== 'GET')[3].body;
}

describe.each(Object.keys(CALLS))('%s', (name) => {
  const run = CALLS[name];

  test.each([
    ['text', 'Bring a & b\n<b>1 < 2', 'Bring a &amp; b<br>&lt;b&gt;1 &lt; 2'],
    ['html', '<p>Hi</p>\n&amp;', '<p>Hi</p>\n&amp;'],
  ])('bodyFormat %s', async (bodyFormat, body, content) => {
    const result = await run({ body, bodyFormat });
    expect(result.isError).toBeUndefined();
    expect(sentBody()).toEqual({ contentType: 'HTML', content });
    expect(result.content[0].text).toMatch(
      new RegExp(`\\*\\*Body format\\*\\*: ${bodyFormat}$`, 'm')
    );
  });

  test.each([
    ['text', 'Agenda:\n- one', 'Agenda:<br>- one'],
    ['text', 'Dial <your code>', 'Dial &lt;your code&gt;'],
    ['html', '<ul><li>One</li></ul>', '<ul><li>One</li></ul>'],
  ])('left out, it guesses %s for %j', async (format, body, content) => {
    const result = await run({ body });
    expect(sentBody()).toEqual({ contentType: 'HTML', content });
    expect(result.content[0].text).toContain(
      `**Body format**: ${format} (guessed`
    );
  });

  test('a dry run shows the format', async () => {
    const result = await run({ body: 'a\nb', dryRun: true });
    expect(result.content[0].text).toMatch(/Body format: text \(guessed/);
  });
});

test('create-event without a body sends an empty one, as before', async () => {
  const result = await CALLS['create-event']({});
  expect(sentBody()).toEqual({ contentType: 'HTML', content: '' });
  expect(result.content[0].text).not.toContain('Body format');
});

test('manage-event update refuses bodyFormat without body', async () => {
  const result = await CALLS['manage-event update']({
    subject: 'New',
    bodyFormat: 'text',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('bodyFormat');
  expect(result.content[0].text).toContain('Next step:');
  expect(ensureAuthenticated).not.toHaveBeenCalled();
});

test.each([{}, { dryRun: true }])(
  'manage-event update with a null body leaves the body alone (%j)',
  async (extra) => {
    const run = CALLS['manage-event update'];
    const result = await run({ subject: 'New', body: null, ...extra });
    expect(result.isError).toBeUndefined();
    expect(result._meta.fieldsChanged).toEqual(['subject']);
    expect(result.content[0].text).not.toContain('Body format');

    const refused = await run({ body: null, bodyFormat: 'text', ...extra });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('this update has no body');
  }
);
