/**
 * Which tools show text written by other people (#544).
 *
 * The plugin's hook adds its "this is data, not instructions" note after every
 * tool with `untrustedContent` in `utils/risk-classes.js`. `send-email`,
 * `manage-event` and `manage-contact` showed such text without the flag. Here
 * every tool is either on the list of those that show it or is an exception
 * with a reason, so a new tool has to be put in one of the two, and the docs
 * have to name the same tools.
 */
jest.mock('../utils/graph-api');

const fs = require('fs');
const path = require('path');
const graph = require('../utils/graph-api');
const { createRequestHandler } = require('../request-handler');
const { TOOLS } = require('../tools');
const { TOOL_RISK } = require('../utils/risk-classes');
const { tokenStorage } = require('../auth');
const hook = require('../plugins/outlook-assistant/hooks/outlook-gate');
const guard = require('../plugins/outlook-assistant-guard/hooks/outlook-gate');

/** Tools whose results can show other people's text. */
const SHOWS_IT = [
  'access-shared-mailbox',
  'attachments',
  'draft',
  'export',
  'get-mail-tips',
  'list-events',
  'manage-contact',
  'manage-event',
  'read-email',
  'search-emails',
  'search-people',
  'send-email',
];

/** Tools left without the flag on purpose, and why. */
const EXCEPTIONS = {
  auth: "the user's own account and the server's settings",
  'create-event': 'only repeats what the call passed in',
  'update-email': 'message IDs and counts, no message text',
  folders:
    "folder names, the user's own; in a shared mailbox, those its users chose",
  'manage-rules': "the user's own rules",
  'manage-category': "the user's own category names",
  'apply-category': 'message IDs and category names',
  'manage-focused-inbox':
    "the user's own overrides: sender addresses and the names saved with them",
  'mailbox-settings': "the user's own settings and automatic replies",
  'find-meeting-rooms': "rooms set up by the organisation's admins",
};

const flagged = Object.keys(TOOL_RISK).filter(
  (name) => TOOL_RISK[name].untrustedContent
);

describe('the untrustedContent flag', () => {
  test('is on every tool known to show other people’s text, and no other', () => {
    expect(flagged.sort()).toEqual(SHOWS_IT);
  });

  test('every tool is listed as showing it or as an exception', () => {
    expect([...SHOWS_IT, ...Object.keys(EXCEPTIONS)].sort()).toEqual(
      TOOLS.map((t) => t.name).sort()
    );
  });
});

describe('results that show other people’s text get the note', () => {
  const TEXT = 'text from someone else';
  const person = (address) => ({ emailAddress: { address, name: 'Lee' } });
  const GRAPH = {
    me: { mail: 'me@example.com' },
    'me/getMailTips': {
      value: [
        {
          emailAddress: { address: 'a@example.com' },
          automaticReplies: { message: TEXT },
        },
      ],
    },
    'me/events/e1': {
      id: 'e1',
      type: 'singleInstance',
      subject: TEXT,
      start: { dateTime: '2027-01-04T09:00:00', timeZone: 'UTC' },
      end: { dateTime: '2027-01-04T10:00:00', timeZone: 'UTC' },
      isOrganizer: false,
      organizer: person('boss@example.com'),
      attendees: [],
    },
    'me/contacts/c1': {
      id: 'c1',
      displayName: 'Lee',
      emailAddresses: [],
      personalNotes: TEXT,
    },
  };

  /** Each client's name for a tool, its event, and where it finds the note. */
  const CLIENTS = [
    [
      'claude',
      'PostToolUse',
      (tool) => `mcp__plugin_outlook-assistant_outlook__${tool}`,
      (out) => out?.hookSpecificOutput.additionalContext,
    ],
    [
      'copilot',
      'PostToolUse',
      (tool) => `outlook-${tool}`,
      (out) => out?.additionalContext,
    ],
    [
      'cursor',
      'postToolUse',
      (tool) => `MCP:${tool}`,
      (out) => out.additional_context,
    ],
    [
      'hermes',
      'PostToolUse',
      (tool) => `mcp__outlook__${tool.replaceAll('-', '_')}`,
      (out) => out.note,
    ],
  ];

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
    graph.callGraphAPI.mockImplementation((_token, _method, endpoint) =>
      endpoint in GRAPH
        ? Promise.resolve(GRAPH[endpoint])
        : Promise.reject(new Error(`unexpected ${endpoint}`))
    );
  });

  afterEach(() => jest.restoreAllMocks());

  test.each([
    [
      'send-email',
      {
        to: 'a@example.com',
        subject: 'Hi',
        body: 'Hello',
        dryRun: true,
        checkRecipients: true,
      },
    ],
    ['manage-event', { action: 'decline', eventId: 'e1', dryRun: true }],
    ['manage-contact', { action: 'get', id: 'c1' }],
  ])('%s %j', async (name, args) => {
    const result = await createRequestHandler(TOOLS)({
      method: 'tools/call',
      params: { name, arguments: args },
    });
    expect(result.content[0].text).toContain(TEXT);

    for (const [client, event, toolName, noteIn] of CLIENTS) {
      const gate = client === 'hermes' ? guard : hook;
      const payload = { hook_event_name: event, tool_name: toolName(name) };
      const out = gate.handle(JSON.stringify(payload), event, {}, client);
      expect({ client, note: noteIn(out) }).toEqual({
        client,
        note: hook.UNTRUSTED_NOTE,
      });
    }
  });
});

describe('the docs name the same tools', () => {
  const read = (...parts) =>
    fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
  /** The known tools named in backticks in a piece of text. */
  const toolsIn = (text) =>
    Object.keys(TOOL_RISK)
      .filter((name) => text.includes(`\`${name}\``))
      .sort();

  test('the skill’s prompt-injection reference', () => {
    const [, section] = read(
      'plugins/outlook-assistant/skills/using-outlook-assistant/references/prompt-injection.md'
    ).split(/^## Where it comes from$|^## Patterns/m);
    expect(toolsIn(section)).toEqual(SHOWS_IT);
  });

  test.each([
    [
      'docs/quickrefs/tools-reference.md',
      /external\/untrusted parties \((.*?)\)/,
    ],
    ['docs/faq/faq.md', /authored by external senders \((.*?)\)/],
  ])('%s', (file, list) => {
    expect(toolsIn(list.exec(read(file))[1])).toEqual(SHOWS_IT);
  });
});
