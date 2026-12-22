/**
 * The plugin hook's set-auto-replies reason against the server itself.
 *
 * The hook can't require server code, so it restates the schedule rules of
 * settings/schedule.js. It went stale when those rules changed: it said a
 * lone start was ignored after the server had begun to refuse it. Here every
 * combination of arguments goes through both the hook and the real handler's
 * dry run (via the dispatcher, which coerces them), and they must agree.
 */
jest.mock('../utils/graph-api', () => ({
  ...jest.requireActual('../utils/graph-api'),
  callGraphAPI: jest.fn(() => Promise.resolve({ status: 'disabled' })),
}));

const { createRequestHandler } = require('../request-handler');
const { TOOLS } = require('../tools');
const { tokenStorage } = require('../auth');
const config = require('../config');
const {
  preToolUse,
} = require('../plugins/outlook-assistant/hooks/outlook-gate');

const ENABLED = [undefined, null, true, 'true', false, 'false'];
const TIMES = [
  undefined,
  null,
  '',
  ' \t',
  '2026-03-10T09:00',
  '2026-03-10T09:30:00.5',
  '2026-03-10T09:00:00Z',
  '2026-03-10T20:00:00+11:00',
  '2026-03-15T17:00:00',
  ' 2026-03-15T17:00:00z ',
  '2026-03-10',
  '2026-02-30T09:00',
  '2026-03-10T25:00',
  '2026-03-10T24:00Z',
  '1899-03-10T09:00Z',
  '2026-03-10 09:00',
  '2026-03-10t09:00',
  '2026-03-10T09:00+1100',
  'next Monday',
];

const CALLS = ENABLED.flatMap((enabled) =>
  TIMES.flatMap((startDateTime) =>
    TIMES.map((endDateTime) => ({ enabled, startDateTime, endDateTime }))
  )
);

const handler = createRequestHandler(TOOLS);

async function serverOutcome(args) {
  const result = await handler({
    method: 'tools/call',
    params: { name: 'mailbox-settings', arguments: { ...args, dryRun: true } },
  });
  const [{ text }] = result.content;
  if (result.isError) {
    return text.includes('Nothing was changed.') ? 'refused' : text;
  }
  const status = /^Status: (.*)$/m.exec(text)?.[1] ?? text;
  if (status.includes('(unchanged)')) return 'unchanged';
  return /^(off|on now|scheduled)/.exec(status)?.[1] ?? status;
}

function hookOutcome(args) {
  const text = preToolUse(
    {
      tool_name: 'mcp__plugin_outlook-assistant_outlook__mailbox-settings',
      tool_input: args,
    },
    {}
  ).hookSpecificOutput.permissionDecisionReason;
  if (text.includes('will refuse this and change nothing')) return 'refused';
  if (text.includes('The server refuses it if')) return 'scheduled or refused';
  if (text.includes('Turns off')) return 'off';
  if (text.includes('until switched off')) return 'on now';
  if (text.includes('in that time')) return 'scheduled';
  if (text.includes('without turning replies on or off')) return 'unchanged';
  return text;
}

const zone = config.DEFAULT_TIMEZONE;

beforeEach(() => {
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  config.DEFAULT_TIMEZONE = zone;
  jest.restoreAllMocks();
});

test.each([
  'Australia/Melbourne',
  'America/Los_Angeles',
  'Pacific/Kiritimati',
  'UTC',
])('the hook says what the server does, in %s', async (timeZone) => {
  config.DEFAULT_TIMEZONE = timeZone;
  const seen = new Set();
  const wrong = [];
  for (const call of CALLS) {
    const args = {
      action: 'set-auto-replies',
      internalReplyMessage: 'Away',
      ...call,
    };
    const hook = hookOutcome(args);
    const server = await serverOutcome(args);
    seen.add(server);
    if (!hook.split(' or ').includes(server)) {
      wrong.push({ ...call, hook, server });
    }
  }
  expect(wrong).toEqual([]);
  // Every outcome came up, so the comparison isn't passing on errors alone.
  expect([...seen].sort()).toEqual([
    'off',
    'on now',
    'refused',
    'scheduled',
    'unchanged',
  ]);
});

// The clocks go forward at 2 am, so 02:30 is read as 03:30: the later clock
// time is the earlier instant. The hook doesn't know the server's zone, so
// it must not say this is refused.
test('a window across a clock change is never called refused', async () => {
  config.DEFAULT_TIMEZONE = 'Australia/Melbourne';
  const args = {
    action: 'set-auto-replies',
    enabled: true,
    startDateTime: '2026-10-04T03:10',
    endDateTime: '2026-10-04T02:30',
  };
  expect(await serverOutcome(args)).toBe('scheduled');
  expect(hookOutcome(args)).toBe('scheduled or refused');
});
