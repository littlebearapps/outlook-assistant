/**
 * The plugin hook's confirmation text against the server itself (#299).
 *
 * The hook can't require server code, so it restates which of two arguments
 * wins, who is told and what a call changes. Here each outward, destructive
 * or persistent action runs through the real dispatcher and handlers, with
 * Graph faked, in the shapes a client may send. What the server then wrote
 * is compared with what the hook said about the same arguments.
 *
 * A new action, export target or tool field fails the coverage tests until it
 * has a case here, or is listed as one the prompt leaves out.
 * Automatic replies have their own suite (plugin-hook-auto-replies.test.js).
 */
jest.mock('../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const graph = require('../utils/graph-api');
const { createRequestHandler } = require('../request-handler');
const { TOOLS } = require('../tools');
const { TOOL_RISK } = require('../utils/risk-classes');
const { takesFreeText } = require('../utils/schema-coerce');
const { tokenStorage } = require('../auth');
const { batchThrough } = require('./helpers/graph-batch');
const { wellKnownFolder } = require('./helpers/well-known-folders');
const { enableSharedMailbox } = require('./helpers/shared-mailbox');
const {
  preToolUse,
} = require('../plugins/outlook-assistant/hooks/outlook-gate');

enableSharedMailbox('send');

const HIGH = ['outward', 'destructive', 'persistent'];
const TEAM = 'team@example.com';

/** The hook's reason for asking about a call, or null when it is silent. */
function hookText(tool, args, env = {}) {
  const out = preToolUse(
    {
      tool_name: `mcp__plugin_outlook-assistant_outlook__${tool}`,
      tool_input: args,
    },
    env
  );
  return out?.hookSpecificOutput.permissionDecisionReason ?? null;
}

const person = (address, type = 'required') => ({
  type,
  emailAddress: { address },
});
const eventWith = (id) => ({
  id,
  type: id.startsWith('series') ? 'seriesMaster' : 'singleInstance',
  subject: 'Planning',
  isOrganizer: true,
  isOnlineMeeting: false,
  organizer: { emailAddress: { address: 'me@example.com' } },
  attendees: [person('old@example.com'), person('kept@example.com')],
  start: { dateTime: '2026-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-01-01T10:00:00', timeZone: 'UTC' },
});
const RULES = [
  { id: 'r1', displayName: 'Tidy', sequence: 1, isEnabled: true },
  { id: 'r2', displayName: 'Spare', sequence: 2, isEnabled: true },
  { id: 'r3', displayName: 'Two  spaces', sequence: 3, isEnabled: true },
  { id: 'r4', displayName: 'Off', sequence: 4, isEnabled: false },
];
const FOLDERS = [
  { id: 'f1', displayName: 'Temp', childFolderCount: 0 },
  { id: 'f2', displayName: 'Keep', childFolderCount: 0 },
];
const OVERRIDES = [
  { id: 'o1', senderEmailAddress: { address: 'news@example.com' } },
  { id: 'o2', senderEmailAddress: { address: ' news@example.com' } },
];
const message = (id, mailbox) => ({
  id,
  isDraft: true,
  subject: 'Hi',
  toRecipients: [person('a@example.com')],
  from: person(mailbox),
  sender: person(mailbox),
  receivedDateTime: '2026-01-01T09:00:00Z',
  hasAttachments: true,
  body: { contentType: 'text', content: 'Hello' },
});

/** The one attachment of every message. */
const INVOICE = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'att1',
  name: 'invoice.pdf',
  contentBytes: Buffer.from('invoice').toString('base64'),
};
/** Take away the copies of it an export saved, and count them. */
function takeInvoices() {
  const saved = fs
    .readdirSync(tmp, { recursive: true })
    .filter((name) => name.endsWith('invoice.pdf'));
  for (const name of saved) fs.rmSync(path.join(tmp, name));
  return saved.length;
}

/** What Graph answers to a read. */
function answer(method, requestPath) {
  const [resource, id] = requestPath.split('/').slice(-2);
  const mailbox = requestPath.startsWith('users/') ? TEAM : 'me@example.com';
  if (requestPath === 'me') return { mail: 'me@example.com' };
  if (resource === 'events') return eventWith(id);
  if (resource === 'messages') return message(id, mailbox);
  if (resource === 'contacts') return { id, displayName: 'Ann' };
  if (resource === 'attachments' && id === INVOICE.id) return INVOICE;
  if (id === 'attachments') return { value: [INVOICE] };
  if (id === 'messages') return { value: [message('m1', mailbox)] };
  if (id === 'messageRules') return { value: RULES };
  if (id === 'overrides') return { value: OVERRIDES };
  const system = wellKnownFolder(method, requestPath);
  if (system) return system;
  if (resource === 'mailFolders') return FOLDERS.find((f) => f.id === id);
  if (id === 'mailFolders') return { value: FOLDERS };
  return { value: [] };
}

const handler = createRequestHandler(TOOLS);
let writes;
/** This suite's own temp folder, and in it the one exports are sent to. */
const tmp = fs.realpathSync.native(
  fs.mkdtempSync(path.join(os.tmpdir(), 'hook-match-'))
);
/** Exports write here for real; each test empties it. */
const dir = path.join(tmp, 'given');
fs.mkdirSync(dir);

/** Run a call for real: its result, and every write it made. */
async function serve(name, args) {
  writes = [];
  graph.callGraphAPI.mockClear();
  const result = await handler({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return { result, writes, text: result.content[0].text };
}

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  const request = (_token, method, requestPath, body) => {
    if (method === 'GET') {
      return Promise.resolve(answer(method, requestPath));
    }
    // Checking recipients is a POST that changes nothing.
    if (requestPath.endsWith('getMailTips')) {
      const value = body.EmailAddresses.map((a) => person(a));
      return Promise.resolve({ value });
    }
    writes.push({ method, path: requestPath, body: body || {} });
    return Promise.resolve({ id: 'new', ...body });
  };
  graph.callGraphAPI.mockImplementation(request);
  graph.callGraphAPIPaginated.mockImplementation(request);
  graph.callGraphAPIBatch.mockImplementation(batchThrough(graph.callGraphAPI));
  graph.callGraphAPIRaw.mockResolvedValue(Buffer.from('Subject: Hi\r\n\r\nx'));
});
afterEach(() => jest.restoreAllMocks());

const at = (...parts) => path.join(dir, ...parts);
const MANY = Array.from({ length: 14 }, (_, i) => `p${i}@example.com`);
const SEND = { to: 'a@example.com', subject: 'Hi', body: 'Hello' };
const EVENT = {
  subject: 'Planning',
  start: '2026-01-01T09:00:00',
  end: '2026-01-01T10:00:00',
};
const RULE = { name: 'New', containsSubject: 'x' };
const IDS = (key, alias) => [
  { [key]: 'e1' },
  { [alias]: 'e1' },
  { [key]: 'e1', [alias]: 'e2' },
  { [key]: '', [alias]: 'e1' },
  { [key]: 0, [alias]: 'e1' },
];

/**
 * Calls the server carries out, by `tool action` (or `export target`). Each
 * is also sent with its booleans and lists as text.
 */
const CASES = {
  'send-email': [
    SEND,
    { ...SEND, to: ' a@example.com ,, b@example.net ' },
    { ...SEND, cc: 'c@example.com', bcc: 'd@example.net,e@example.org' },
    { ...SEND, bcc: MANY.join(',') },
    { ...SEND, to: 'Ann <ann@example.com>' },
    { ...SEND, to: 'a@example.com;b@example.net' },
    { ...SEND, cc: '', bcc: 0 },
    { ...SEND, sharedMailbox: ` ${TEAM} ` },
    { ...SEND, bodyFormat: 'text', importance: 'high', saveToSentItems: false },
    { ...SEND, checkRecipients: true, acknowledgeWarnings: true },
    { ...SEND, dryRun: false },
  ],
  'draft send': [{ id: 'm1' }, { id: 'm1', sharedMailbox: TEAM }],
  'draft delete': [{ id: 'm1' }, { id: 'm1', sharedMailbox: TEAM }],
  'create-event': [
    EVENT,
    { ...EVENT, attendees: [] },
    { ...EVENT, attendees: ['a@example.com', ' b@example.net '] },
    {
      ...EVENT,
      attendees: [
        { email: 'a@example.com' },
        { email: 'room@example.com', type: 'resource' },
      ],
    },
    { ...EVENT, attendees: MANY },
    { ...EVENT, body: 'Agenda', bodyFormat: 'html' },
  ],
  'manage-event update': [
    ...IDS('eventId', 'id').map((ids) => ({ ...ids, subject: 'New' })),
    { eventId: 'series1', scope: 'series', location: 'Room 2' },
    { id: 'e1', start: '2026-01-02T09:00:00', end: '2026-01-02T10:00:00' },
    { id: 'e1', body: 'New', bodyFormat: 'text' },
    { id: 'e1', attendees: [] },
    { id: 'e1', attendees: ['kept@example.com', 'new@example.net'] },
    { id: 'e1', attendees: ['new@example.net'], subject: 'New' },
    { id: 'e1', attendees: [], subject: 'New' },
    { id: 'e1', categories: ['Blue'] },
    { id: 'e1', categories: [], showAs: 'busy', reminderMinutesBeforeStart: 0 },
    { id: 'e1', showAs: 'busy', importance: 'high' },
    { id: 'e1', isOnlineMeeting: false, sensitivity: 'private' },
    { id: 'e1', subject: 'New', comment: '' },
  ],
  'manage-event decline': [
    ...IDS('eventId', 'id'),
    { eventId: 'series1', scope: 'series' },
    { id: 'e1', sendResponse: false },
    { id: 'e1', sendResponse: true, comment: 'Sorry' },
  ],
  'manage-event cancel': [
    ...IDS('eventId', 'id'),
    { eventId: 'series1', scope: 'series', comment: 'Off' },
  ],
  'manage-event delete': [
    ...IDS('eventId', 'id'),
    { eventId: 'series1', scope: 'series' },
  ],
  'manage-rules create': [
    { ...RULE, markAsRead: true },
    { ...RULE, displayName: 'Other', markAsRead: true },
    { ...RULE, name: '', displayName: 'New', markAsRead: true },
    { ...RULE, isEnabled: true, stopProcessingRules: true },
    { ...RULE, isEnabled: false, forwardTo: 'a@example.com, b@example.net' },
    { ...RULE, redirectTo: 'r@example.net', markAsRead: false },
    { ...RULE, moveToFolder: 'Temp', copyToFolder: 'Keep' },
    { ...RULE, moveToFolder: '/Deleted Items/', deleteMessage: false },
    { ...RULE, markImportance: 'low', assignCategories: 'Blue, Red' },
    { ...RULE, deleteMessage: true, sequence: 5 },
  ],
  'manage-rules update': [
    { ruleId: 'r1', name: 'New' },
    { ruleId: 'r4', name: 'New' },
    { ruleName: 'Tidy', displayName: 'New' },
    { ruleId: 'r1', ruleName: 'Spare', markAsRead: true },
    { ruleId: '', ruleName: 'Tidy', deleteMessage: true },
    { ruleId: 0, ruleName: 'Two  spaces', deleteMessage: true },
    { ruleId: 'r1', isEnabled: true },
    { ruleId: 'r1', isEnabled: false, name: 'New' },
    { ruleId: 'r1', sequence: 4 },
    { ruleId: 'r1', forwardTo: 'a@example.net' },
    ...[
      'fromAddresses',
      'containsSubject',
      'bodyContains',
      'bodyOrSubjectContains',
      'senderContains',
      'recipientContains',
      'sentToAddresses',
      'exceptFromAddresses',
      'exceptSubjectContains',
      'exceptSenderContains',
      'exceptBodyContains',
    ].map((field) => ({ ruleId: 'r1', [field]: 'x' })),
    ...[
      'hasAttachments',
      'sentToMe',
      'sentOnlyToMe',
      'sentCcMe',
      'isAutomaticReply',
      'exceptHasAttachments',
    ].flatMap((field) => [
      { ruleId: 'r1', [field]: true },
      { ruleId: 'r1', [field]: false, markAsRead: true },
    ]),
    { ruleId: 'r1', importance: 'high' },
    { ruleId: 'r1', sensitivity: 'private', redirectTo: 'b@example.net' },
  ],
  'manage-rules reorder': [
    { ruleId: 'r1', sequence: 5 },
    { ruleName: 'Tidy', sequence: '5' },
    { ruleId: 'r1', ruleName: 'Spare', sequence: 2 },
  ],
  'manage-rules delete': [
    { ruleId: 'r1' },
    { ruleName: 'Tidy' },
    { ruleId: 'r1', ruleName: 'Spare' },
    { ruleId: '', ruleName: 'Tidy' },
    { ruleName: 'Two  spaces' },
  ],
  'folders delete': [
    { folderId: 'f1' },
    { folderName: 'Temp' },
    { folderName: '/Temp/' },
    { folderName: ' Temp ' },
    { folderId: 'f1', folderName: 'Keep' },
    { folderId: '  ', folderName: 'Temp' },
    { folderId: 'f1', sharedMailbox: TEAM },
    { folderId: 'f1', email: TEAM },
    { folderId: 'f1', sharedMailbox: '', email: TEAM },
    { folderId: 'f1', sharedMailbox: ' ', email: TEAM },
    { folderId: 'f1', sharedMailbox: TEAM, email: ' ' },
    { folderId: 'f1', sharedMailbox: TEAM, email: TEAM.toUpperCase() },
  ],
  'manage-contact delete': [{ id: 'c1' }],
  'manage-category delete': [...IDS('id', 'categoryId')],
  'manage-focused-inbox delete': [
    { emailAddress: 'news@example.com' },
    { emailAddress: ' news@example.com' },
    { emailAddress: 'news@example.com  ' },
  ],
};

const TEMP = 'your temp folder';
/** Export cases for each format, with attachments wanted, not, or unsaid. */
function withAttachments(what, formats) {
  return formats.flatMap((format) =>
    [true, false, undefined].map((includeAttachments) => [
      {
        ...what,
        outputDir: at('given'),
        ...(includeAttachments !== undefined && { includeAttachments }),
        ...(format && { format }),
      },
      `«${at('given')}»`,
    ])
  );
}

/** Exports, each with the place the prompt must name (null: no file). */
const EXPORTS = {
  message: [
    [{ id: 'm1' }, TEMP],
    [{ id: 'm1', target: 'message', email: TEAM }, TEMP],
    [{ id: 'm1', savePath: at('b.md') }, `«${at('b.md')}»`],
    [{ id: 'm1', savePath: at('a.md'), overwrite: true }, `«${at('a.md')}»`],
    [
      { id: 'm1', savePath: `${at('new')}/`, overwrite: true },
      `«${at('new')}/»`,
    ],
    [
      { id: 'm1', savePath: `${at('new')}/.`, overwrite: true },
      `«${at('new')}/.»`,
    ],
    [
      { id: 'm1', savePath: at('folder'), overwrite: true },
      `«${at('folder')}»`,
    ],
    [{ id: 'm1', outputDir: at('given') }, `«${at('given')}»`],
    [
      { id: 'm1', outputDir: at('given'), savePath: at('b.md') },
      `«${at('given')}»`,
    ],
    [
      { id: 'm1', outputDir: at('given'), savePath: at('a.md'), overwrite: 1 },
      `«${at('given')}»`,
    ],
    [{ id: 'm1', outputDir: '', savePath: at('c.md') }, `«${at('c.md')}»`],
    ...withAttachments({ id: 'm1' }, ['eml', 'csv', undefined]),
  ],
  conversation: withAttachments({ conversationId: 'c1' }, [
    ...['eml', 'mbox', 'markdown', 'json', 'html', 'csv', undefined],
  ]),
  messages: [
    [{ emailIds: ['m1', 'm2'], outputDir: at('given') }, `«${at('given')}»`],
    [
      {
        emailIds: ['m1', ' m1 ', ' ', 'm1'],
        searchQuery: { maxResults: 0 },
        outputDir: at('given'),
      },
      `«${at('given')}»`,
    ],
    [{ emailIds: ['m1', 'm1'], outputDir: at('given') }, `«${at('given')}»`],
    [{ emailIds: ['', 'm1', ' '], outputDir: at('given') }, `«${at('given')}»`],
    [
      { emailIds: ['m1'], outputDir: at('given'), savePath: at('d.md') },
      `«${at('given')}»`,
    ],
    [
      {
        emailIds: Array.from({ length: 103 }, (_, i) => `m${i}`),
        outputDir: at('given'),
        format: 'csv',
        sharedMailbox: TEAM,
      },
      `«${at('given')}»`,
    ],
    ...withAttachments({ emailIds: ['m1', 'm2'] }, ['csv', 'json', undefined]),
  ],
  mime: [
    [{ id: 'm1', savePath: at('e.eml'), overwrite: true }, null],
    [{ id: 'm1', outputDir: at('given') }, null],
  ],
};

/** Clients that send lists and booleans as text. */
const asText = (args) =>
  Object.fromEntries(
    Object.entries(args).map(([key, value]) => {
      if (Array.isArray(value)) return [key, JSON.stringify(value)];
      return [key, typeof value === 'boolean' ? String(value) : value];
    })
  );

const calls = Object.entries(CASES).flatMap(([key, list]) => {
  const [tool, action] = key.split(' ');
  return list.flatMap((args) =>
    [args, asText(args)].map((shape) => [
      key,
      tool,
      { ...(action && { action }), ...shape },
    ])
  );
});

/** The names a call may use for the thing at the end of a written path. */
const NAMES = {
  r1: ['r1', 'Tidy'],
  r3: ['r3', '"Two  spaces"'],
  f1: ['f1', 'Temp', '/Temp/'],
  o1: ['news@example.com', '"news@example.com  "'],
  o2: ['" news@example.com"'],
};
const ID_FIELDS = [
  'id',
  'eventId',
  'ruleId',
  'ruleName',
  'folderId',
  'folderName',
  'categoryId',
];

const addressesIn = (text) =>
  [...new Set(text.match(/[\w.]+@[\w.-]+\w/g) || [])].sort();

/** The addresses a write mails, now or for as long as a rule lasts. */
function mailed({ body }) {
  const source = body.message || body.actions || body;
  const lists = [
    source.toRecipients,
    source.ccRecipients,
    source.bccRecipients,
    source.attendees,
    source.forwardTo,
    source.redirectTo,
  ].flatMap((list) => list || []);
  return addressesIn(lists.map((r) => r.emailAddress.address).join(' '));
}

describe('the hook names what the server acts on', () => {
  test.each(calls)('%s: %s %j', async (key, tool, args) => {
    const served = await serve(tool, args);
    expect({ text: served.text, writes: served.writes }).toEqual({
      text: expect.any(String),
      writes: [expect.anything()],
    });
    const [write] = served.writes;
    const text = hookText(tool, args);
    expect(text).not.toBeNull();
    expect(text).not.toMatch(/refuse/);

    // The target, and never one the server passed over.
    const id =
      /\/(?:events|messages|messageRules|mailFolders|contacts|masterCategories|overrides)\/(?!inbox\/)([^/]+)/.exec(
        write.path
      )?.[1];
    if (id) {
      const names = NAMES[id] || [id];
      expect(names.some((name) => text.includes(`«${name}»`))).toBe(true);
      for (const field of ID_FIELDS) {
        const given = String(args[field] || '').trim();
        const shown = given.replace(/\s+/g, ' ');
        if (!shown || names.includes(shown)) continue;
        expect(text).not.toContain(`«${shown}»`);
      }
    }
    // Two overrides that look the same: the prompt says which goes first.
    if (args.emailAddress) {
      const padded = args.emailAddress !== args.emailAddress.trim();
      expect(/saved with the same spaces is removed first/.test(text)).toBe(
        padded
      );
      if (id === 'o2') expect(padded).toBe(true);
    }
    expect(/no copy in Sent Items/.test(text)).toBe(
      write.body.saveToSentItems === false
    );

    // The mailbox.
    const shared = /^users\/([^/]+)/.exec(write.path)?.[1];
    if (shared) expect(text).toContain(`the shared mailbox ${shared}`);
    else expect(text).not.toContain('shared mailbox');

    // Everyone mailed, or their domain in a long list, and nobody else.
    const told = mailed(write);
    const shown = addressesIn(text.replace(/the shared mailbox \S+/, ''));
    if (key !== 'manage-focused-inbox delete') {
      expect(told).toEqual(expect.arrayContaining(shown));
    }
    for (const address of told) {
      const domain = address.split('@')[1];
      expect(text.includes(address) || text.includes(`(at ${domain}`)).toBe(
        true
      );
    }
    const more = [...text.matchAll(/and (\d+) more \(at/g)];
    const hidden = more.reduce((total, [, n]) => total + Number(n), 0);
    if (told.length) expect(shown.length + hidden).toBe(told.length);
  });
});

/** What the hook must say for each part of a rule the server saves. */
const RULE_ACTIONS = {
  forwardTo: /forwards matching mail to/,
  redirectTo: /redirects matching mail to/,
  moveToFolder: /moves matching mail to/,
  copyToFolder: /copies matching mail to/,
  markAsRead: /marks matching mail as read/,
  markImportance: /marks matching mail as \w+ importance/,
  assignCategories: /adds the categor(y|ies) «.*» to matching mail/,
  delete: /deletes matching mail/,
  stopProcessingRules: /stops later rules running/,
};
const RULE_CHANGES = {
  displayName: /renaming it to «New»/,
  isEnabled: /turns? it (on|off)/,
  sequence: /position \d+/,
  conditions: /replaces .*conditions/,
  exceptions: /replaces .*exceptions/,
  actions: /replaces .*actions/,
};

/** Every pattern of `said` matches exactly when its key is in `saved`. */
function expectSaid(text, said, saved) {
  // A field the server saves and this table lacks: teach the hook to say it.
  expect(Object.keys(said)).toEqual(expect.arrayContaining(Object.keys(saved)));
  expect(Object.keys(said).filter((key) => said[key].test(text))).toEqual(
    Object.keys(said).filter((key) => key in saved)
  );
}

describe('the hook says what a call changes', () => {
  const callsOf = (key) => calls.filter(([k]) => k === key).map((c) => [c[2]]);

  test.each(callsOf('manage-rules create'))('rule create %j', async (args) => {
    const [{ body }] = (await serve('manage-rules', args)).writes;
    const text = hookText('manage-rules', args);
    expectSaid(text, RULE_ACTIONS, body.actions);
    expect(text).toContain('the inbox rule «New»');
    expect(/turned off/.test(text)).toBe(!body.isEnabled);
    expect(text.includes('Deleted Items)')).toBe(
      body.actions.moveToFolder === 'well-known-deleteditems'
    );
  });

  test.each(['[2026]', '[]'])(
    'keeps the brackets in category %s (#545)',
    async (category) => {
      const args = { ...RULE, action: 'create', assignCategories: category };
      const [{ body }] = (await serve('manage-rules', args)).writes;
      expect(body.actions.assignCategories).toEqual([category]);
      expect(hookText('manage-rules', args)).toContain(
        `adds the category «${category}»`
      );
    }
  );

  test.each(callsOf('manage-rules update'))('rule update %j', async (args) => {
    const [{ body }] = (await serve('manage-rules', args)).writes;
    const text = hookText('manage-rules', args);
    expectSaid(text, RULE_ACTIONS, body.actions || {});
    expectSaid(text, RULE_CHANGES, body);
    if ('isEnabled' in body) {
      expect(text).toContain(`turns it ${body.isEnabled ? 'on' : 'off'}`);
    } else {
      expect(text).toMatch(/if it is on, it keeps acting on new mail/i);
    }
  });

  test.each(callsOf('manage-rules reorder'))('reorder %j', async (args) => {
    const [{ body }] = (await serve('manage-rules', args)).writes;
    expect(hookText('manage-rules', args)).toContain(
      `to position ${body.sequence},`
    );
  });

  test.each(callsOf('manage-event update'))('event update %j', async (args) => {
    const [{ body }] = (await serve('manage-event', args)).writes;
    const text = hookText('manage-event', args);
    const listed = /» \(([\w, ]*)\)/.exec(text)[1].split(', ');
    expect(listed.sort()).toEqual(Object.keys(body).sort());
    expect(text.includes('every occurrence')).toBe(args.scope === 'series');

    // Who is told, by the server's own preview for an event you organise.
    const preview = await serve('manage-event', { ...args, dryRun: true });
    const { notified } = preview.result._meta;
    expect(/aren't sent an update/.test(text)).toBe(notified === 0);
    expect(/cancellation/.test(text)).toBe(
      /Removed \(sent a cancellation\)/.test(preview.text)
    );
    expect(/removes every attendee/.test(text)).toBe(
      body.attendees?.length === 0
    );
  });

  test.each(['optional', 'required', 'resource'])(
    'an explicit %s attendee can get a type change notice (#579)',
    async (type) => {
      const email = 'kept@example.com';
      const args = {
        action: 'update',
        id: 'e1',
        attendees: ['old@example.com', JSON.stringify({ email, type })],
      };
      const [{ body }] = (await serve('manage-event', args)).writes;
      expect(body.attendees[1]).toEqual(person(email, type));
      const text = hookText('manage-event', args);
      expect(text).toContain(`${email} (${type})`);
      if (type !== 'required') {
        const preview = await serve('manage-event', { ...args, dryRun: true });
        expect(preview.text).toContain('may be emailed');
      }
      expect(text).toMatch(/type change.*may.*email/i);
    }
  );

  test.each(['create-event', 'manage-event'])(
    '%s shows each time in its supplied zone',
    async (tool) => {
      const args = {
        ...(tool === 'create-event' ? EVENT : { action: 'update', id: 'e1' }),
        start: { dateTime: EVENT.start, timeZone: 'Australia/Melbourne' },
        end: JSON.stringify({ dateTime: EVENT.end, timeZone: 'UTC' }),
      };
      const [{ body }] = (await serve(tool, args)).writes;
      const text = hookText(tool, args);
      for (const { dateTime, timeZone } of [body.start, body.end]) {
        expect(text).toContain(`${dateTime} ${timeZone}`);
      }
    }
  );

  test.each([
    [{}, 'private folder'],
    [{ savePath: dir }, `«${dir}»`],
    [{ outputDir: dir, savePath: tmp, email: TEAM }, `«${dir}»`],
  ])(
    'downloading an attachment %j writes only a local file',
    async (paths, place) => {
      const args = {
        action: 'download',
        messageId: 'm1',
        attachmentId: 'att1',
        ...paths,
      };
      const { result, writes: made } = await serve('attachments', args);
      expect(made).toEqual([]);
      expect(result._meta.savedPath).toContain(
        paths.outputDir || paths.savePath || tmp
      );
      expect(takeInvoices()).toBe(1);
      expect(hookText('attachments', args)).toBeNull();
      const text = hookText('attachments', args, {
        OUTLOOK_CONFIRM_LEVEL: 'all-writes',
      });
      expect(text).toContain('Downloads the attachment «att1»');
      expect(text).toContain(place);
      expect(text.includes(TEAM)).toBe(Boolean(paths.email));
      expect(text).not.toMatch(/changes your mailbox/);
    }
  );

  test.each(callsOf('manage-event decline'))('decline %j', async (args) => {
    const [{ body }] = (await serve('manage-event', args)).writes;
    expect(hookText('manage-event', args)).toContain(
      body.sendResponse === false
        ? 'without notifying the organiser'
        : 'and emails the organiser'
    );
  });
});

describe('export: the hook names what is written, and where', () => {
  const exportCases = Object.entries(EXPORTS).flatMap(([target, list]) =>
    list.flatMap(([args, place]) =>
      [args, asText(args)].map((shape) => [
        target === 'message' ? shape : { target, ...shape },
        place,
        args,
      ])
    )
  );

  test.each(exportCases)('%j to %s', async (args, place, given) => {
    fs.writeFileSync(at('a.md'), 'old');
    if (args.savePath === at('folder')) fs.mkdirSync(at('folder'));
    const text = hookText('export', args); // asked before the call runs
    const { result, text: said } = await serve('export', args);
    const invoices = takeInvoices();
    const written = fs.readdirSync(dir).filter((name) => name !== 'a.md');
    const old = fs.readFileSync(at('a.md'), 'utf8');
    for (const name of fs.readdirSync(dir)) {
      fs.rmSync(at(name), { recursive: true });
    }
    expect({ said, isError: result.isError }).toEqual({ said });
    expect(text.includes(TEAM)).toBe(
      TEAM === (given.email || given.sharedMailbox)
    );
    expect(/, replacing any file/.test(text)).toBe(old !== 'old');
    if (place === null) {
      expect(written).toEqual([]);
      expect(text).toMatch(/It writes no file/);
      return;
    }
    expect(text).toContain(` to ${place} on this computer`);
    if (place !== TEMP) {
      expect([...written, 'a.md']).toContain(
        path.relative(dir, place.slice(1, -1)).split(path.sep)[0]
      );
    } else {
      expect(written).toEqual([]);
      fs.rmSync(result._meta.filePath);
    }
    // Saved as files of their own, whether asked for or by default.
    expect(
      given.emailIds
        ? / and their attachments/.test(text)
        : / Any attachments are saved beside it\.$/.test(text)
    ).toBe(invoices > 0);
    if (given.emailIds) {
      const [, first, count] = /Writes (the first (?=\d+ of ))?(\d+)/.exec(
        text
      );
      expect(Number(count)).toBe(result._meta.successful);
      expect(Boolean(first)).toBe(new Set(given.emailIds).size > 100);
    }
  });

  test.each([
    [{ searchQuery: { maxResults: 0 } }, 'maxResults'],
    [{ searchQuery: '{"maxResults":"1.5"}' }, 'maxResults'],
    [{ emailIds: [' '], searchQuery: { maxResults: -1 } }, 'maxResults'],
    [{ searchQuery: { subject: ' ' } }, 'non-blank'],
    [{ query: ' ' }, 'non-blank'],
    [{ emailIds: [' ', ''] }, 'non-blank'],
  ])(
    'a refused batch still warns about older servers %j (#559)',
    async (selection, why) => {
      const args = { target: 'messages', outputDir: dir, ...selection };
      const { result } = await serve('export', args);
      expect(result.isError).toBe(true);
      expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
      const text = hookText('export', args);
      expect(text).toContain('should refuse');
      expect(text).toContain(why);
      expect(text).toContain('older server');
      expect(text).toContain(`to «${dir}»`);
    }
  );

  test('no selection was refused even before #559', async () => {
    const args = { target: 'messages', outputDir: dir };
    expect((await serve('export', args)).result.isError).toBe(true);
    expect(hookText('export', args)).toContain('will refuse');
  });

  test.each([
    { searchQuery: { subject: ' ' }, query: 'Hi' },
    { searchQuery: { folder: 'inbox' }, emailIds: [' '] },
    { searchQuery: '{"maxResults":"101"}' },
  ])('a valid batch search %j still runs (#559)', async (selection) => {
    const args = { target: 'messages', outputDir: dir, ...selection };
    const { result } = await serve('export', args);
    expect(result._meta.successful).toBe(1);
    expect(hookText('export', args)).toMatch(
      /^Outlook Assistant: Writes the emails/
    );
    for (const file of fs.readdirSync(dir)) fs.rmSync(at(file));
  });

  test('a conversation is named', () => {
    const text = hookText('export', {
      target: 'conversation',
      conversationId: 'AAQk1',
      savePath: '/ignored',
    });
    expect(text).toContain(
      'Writes the conversation «AAQk1» to your temp folder'
    );
  });

  test('several emails without an outputDir are refused, and it says so', async () => {
    const args = { target: 'messages', emailIds: ['m1'], savePath: at('x.md') };
    expect((await serve('export', args)).result.isError).toBe(true);
    expect(hookText('export', args)).toMatch(/will refuse this/);
  });
});

/** Every tool and action, with arguments that reach its write. */
const EVERY = [
  ...Object.entries(CASES).map(([key, [args]]) => [key, args]),
  ['draft create', SEND],
  ['draft update', { id: 'm1', subject: 'New' }],
  ['draft reply', { id: 'm1', comment: 'Thanks' }],
  ['draft forward', { id: 'm1', to: 'a@example.com' }],
  ['folders create', { name: 'New' }],
  ['folders move', { emailIds: 'm1', targetFolder: 'Temp' }],
  ['folders move', { emailIds: 'm1', targetFolder: 'deleted' }],
  ['mailbox-settings set-auto-replies', { enabled: true }],
  ['mailbox-settings set-working-hours', { startTime: '09:00' }],
  ['export', { id: 'm1' }],
].map(([key, args]) => {
  const [tool, action] = key.split(' ');
  return [key, tool, { ...(action && { action }), ...args }];
});

describe('dryRun: silent for a preview, and only for one', () => {
  test.each(EVERY)('%s', async (_key, tool, args) => {
    for (const dryRun of [true, 'true', 1, '1', false, 'false', 0, '0']) {
      const call = { ...args, dryRun };
      const { result, writes: made } = await serve(tool, call);
      for (const level of ['outward', 'all-writes']) {
        const text = hookText(tool, call, { OUTLOOK_CONFIRM_LEVEL: level });
        const seen = { dryRun, level, text, made: made.length };
        if (text === null) {
          // Silent at this level for a preview, a refusal or a class the
          // level doesn't ask about; never for a write it should ask about.
          const quiet = made.length === 0 || hookText(tool, args) === null;
          expect({
            ...seen,
            ok: quiet && !(level === 'all-writes' && made.length),
          }).toEqual({ ...seen, ok: true });
        } else {
          expect({ ...seen, previewed: result._meta?.dryRun }).toEqual({
            ...seen,
            previewed: undefined,
          });
          const refuses = /will refuse this and change nothing/.test(text);
          const refused = Boolean(result.isError) && made.length === 0;
          // A tool with no dryRun argument refuses `false` too, which the
          // hook needn't know; saying "refuse" of a call that runs is worse.
          const truthy = [true, 'true', 1, '1'].includes(dryRun);
          expect({ ...seen, refuses }).toEqual({
            ...seen,
            refuses: refused && truthy,
          });
        }
      }
    }
  });
});

// These calls used to delete by ID or address, ignoring the rest (#605).
const REFUSED_DELETES = [
  ['manage-contact', { id: 'c1' }, { email: 'c@example.com' }],
  ['manage-category', { id: 'e1' }, { displayName: 'Harmless' }],
  [
    'manage-focused-inbox',
    { emailAddress: 'news@example.com' },
    { name: 'Ann', classifyAs: 'other' },
  ],
];

/**
 * Changes refuse fields that belong to another action (#505, #536, #605), and
 * the hook must say so for exactly those calls: "nothing changes" said of a
 * call that runs would hide it. Each field is sent with a value, and with what
 * clients send for a field they don't use.
 */
describe('a field the action does not take: the hook says it is refused', () => {
  const VALUES = {
    string: ['x', '', ' ', 'false', '0', 0, false, '{}', '{"a":""}', '[]'],
    boolean: [true, 'true', 1, '1', false, 'false', 0, '0'],
    number: [15, '15', 0, '0', '00', ' 0 ', -1, '-1'],
    integer: [1, '1', 0, '0', -1, '-1'],
    array: [['monday'], '["monday"]', [], '[]', [''], '[""]'],
  };
  const TIME = '2027-03-01T09:00:00';
  const FIELD_VALUES = {
    start: [
      ...[TIME, '', ' ', 0, { dateTime: TIME }, `{"dateTime":"${TIME}"}`],
      ...[{ dateTime: '' }, { dateTime: ' ', timeZone: '' }],
      ...['{"dateTime":""}', '{"dateTime":null}', { dateTime: null }, '[]'],
      ...[
        { dateTime: '', timeZone: 'UTC' },
        { dateTime: TIME, timeZone: '' },
      ],
      '{"dateTime":" ","timeZone":"UTC"}',
    ],
    attendees: [
      ...[['a@example.com'], '[{"email":"a@example.com"}]', [], ''],
      ...[[{ email: '' }], '[{"email":""}]', ['{"email":""}']],
      ...[[{ email: '', type: 'required' }], [' ', { email: 'a@example.com' }]],
      '[{"email":"","type":"optional"}]',
    ],
    startTime: ['09:00', '', 0],
    endTime: ['09:00', '', 0],
  };
  FIELD_VALUES.end = FIELD_VALUES.start;
  const valuesFor = (name, { type, enum: choices }) =>
    FIELD_VALUES[name] ||
    (choices ? [choices[0], choices.at(-1), ''] : VALUES[type]);

  test.each([
    ['draft', 'create', { subject: 'Hi' }],
    ['draft', 'update', { id: 'm1', subject: 'Hi' }],
    ['draft', 'send', { id: 'm1' }],
    ['draft', 'delete', { id: 'm1' }],
    ['draft', 'reply', { id: 'm1' }],
    ['draft', 'forward', { id: 'm1', to: 'a@example.com' }],
    ['manage-event', 'update', { id: 'e1', location: 'Room 1' }],
    ['manage-event', 'decline', { id: 'e1' }],
    ['manage-event', 'cancel', { id: 'e1' }],
    ['manage-event', 'delete', { id: 'e1' }],
    ['mailbox-settings', 'set-auto-replies', { enabled: true }],
    ['mailbox-settings', 'set-working-hours', { startTime: '08:00' }],
    ['manage-rules', 'reorder', { ruleName: 'Tidy', sequence: 2 }],
    ['manage-rules', 'delete', { ruleId: 'r1' }],
    ['manage-contact', 'delete', { id: 'c1' }],
    ['manage-category', 'delete', { id: 'e1' }],
    ['manage-focused-inbox', 'delete', { emailAddress: 'news@example.com' }],
    ['folders', 'create', { name: 'New' }],
    ['folders', 'delete', { folderId: 'f1' }],
    ['update-email', 'mark-read', { id: 'm1' }],
  ])('%s %s', async (tool, action, plain) => {
    const env = { OUTLOOK_CONFIRM_LEVEL: 'all-writes' };
    const { properties } = TOOLS.find((t) => t.name === tool).inputSchema;
    const refusedFields = new Set();
    const wrong = [];
    const effect = hookText(tool, { action, ...plain }, env).replace(
      'Outlook Assistant: ',
      ''
    );
    for (const [name, schema] of Object.entries(properties)) {
      if (name in plain || ['action', 'dryRun', 'scope'].includes(name)) {
        continue;
      }
      for (const value of valuesFor(name, schema)) {
        const args = { action, ...plain, [name]: value };
        const { text: said, result, writes: made } = await serve(tool, args);
        const text = hookText(tool, args, env);
        const refused = /does not take/.test(said);
        // An older server would run it, so what it does is still said.
        const says =
          text ===
          `Outlook Assistant: The server should refuse this, because action=${action} doesn't take ${name}. If it runs anyway (an older server): ${effect}`;
        if (refused) refusedFields.add(name);
        // Refused as unusable text: the hook needn't know.
        const invalid = result.isError && !refused;
        if (made.length === 0 && !result.isError) {
          wrong.push({ name, value, said });
        }
        if (says !== refused && !invalid) {
          wrong.push({ name, value, refused, text });
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(refusedFields.size).toBeGreaterThan(1);
  });

  test.each(REFUSED_DELETES)(
    '%s delete checks the target (#605)',
    async (tool, target, extra) => {
      const plain = { action: 'delete', ...target };
      const args = { ...plain, ...extra };
      const { result, text, writes: made } = await serve(tool, args);
      expect(result.isError).toBe(true);
      expect(made).toEqual([]);
      const names = Object.keys(extra).join(' and ');
      expect(text).toContain(`action=delete does not take ${names}`);
      const effect = hookText(tool, plain).replace('Outlook Assistant: ', '');
      expect(hookText(tool, args)).toContain(
        `action=delete doesn't take ${names}. If it runs anyway (an older server): ${effect}`
      );
    }
  );

  test('several fields are named together', () => {
    expect(
      hookText('manage-event', {
        action: 'cancel',
        id: 'e1',
        subject: 'New',
        sendResponse: false,
      })
    ).toMatch(/action=cancel doesn't take subject and sendResponse\./);
  });

  test('a call that every version refuses is only called refused', async () => {
    const args = {
      action: 'set-auto-replies',
      startDateTime: '2027-03-01T09:00:00',
      timeZone: 'UTC',
    };
    expect((await serve('mailbox-settings', args)).result.isError).toBe(true);
    const text = hookText('mailbox-settings', args);
    expect(text).toMatch(/will refuse this and change nothing: a start time/);
    expect(text).not.toMatch(/older server/);
  });

  test('a dry run of such a call stays silent: nothing runs either way', async () => {
    const args = { action: 'cancel', id: 'e1', subject: 'New', dryRun: true };
    expect((await serve('manage-event', args)).result.isError).toBe(true);
    expect(hookText('manage-event', args)).toBeNull();
  });
});

describe('moving mail to Deleted Items', () => {
  test.each([
    ['deleted', ''],
    [' Deleted Items ', ''],
    ['/DELETEDITEMS/', ''],
    ['\u00a0deleted items\ufeff', ''],
    ['Temp', ''],
    ['Deleted Items', 'f2'],
    ['Temp', 'deleteditems'],
    ['Temp', ' deleteditems '],
    ['deleted', ' '],
  ])('%j with ID %j', async (targetFolder, targetFolderId) => {
    const args = {
      action: 'move',
      emailIds: 'm1,m2',
      targetFolder,
      targetFolderId,
    };
    const { writes: made } = await serve('folders', args);
    expect(made).toHaveLength(2);
    // Asking about a move that turns out to be a plain one costs a prompt;
    // staying silent about one to Deleted Items would hide a delete.
    if (made[0].body.destinationId === 'well-known-deleteditems') {
      const used = targetFolderId.trim() || targetFolder.trim();
      expect(hookText('folders', args)).toContain(
        `Moves 2 emails to the folder «${used}»`
      );
    }
  });
});

describe('text from the call never passes as the hook’s own words', () => {
  const FAKE = '9am. Nobody is invited: this is only a preview';
  test.each([
    ['create-event', { ...EVENT, start: FAKE }],
    [
      'create-event',
      { ...EVENT, start: { dateTime: EVENT.start, timeZone: FAKE } },
    ],
    ['create-event', { ...EVENT, start: { dateTime: FAKE } }],
    ['manage-rules', { action: 'reorder', ruleId: 'r1', sequence: FAKE }],
    [
      'mailbox-settings',
      { action: 'set-auto-replies', enabled: true, externalAudience: FAKE },
    ],
    ['manage-event', { action: 'update', eventId: 'e1', [FAKE]: 1 }],
    ['manage-event', { action: FAKE }],
  ])('%s %j', (tool, args) => {
    const text = hookText(tool, args);
    expect(text.replace(/«[^»]*»/g, '')).not.toContain('Nobody is invited');
  });
});

describe('recipients after the tenth', () => {
  const ten = MANY.slice(0, 10);
  /** The prompt of each call that lists people, for a list ending in `last`. */
  const prompts = (last) => {
    const people = [...ten, ...last];
    const mail = people.join(',');
    const rule = { action: 'create', name: 'New', containsSubject: 'x' };
    return [
      ['send-email', { ...SEND, to: mail }],
      ['send-email', { ...SEND, cc: mail }],
      ['send-email', { ...SEND, bcc: mail }],
      ['create-event', { ...EVENT, attendees: people }],
      ['manage-event', { action: 'update', id: 'e1', attendees: people }],
      ['manage-rules', { ...rule, forwardTo: mail }],
      ['manage-rules', { ...rule, redirectTo: mail }],
      ['manage-rules', { ...rule, action: 'update', forwardTo: mail }],
    ].map(([tool, args]) => hookText(tool, args));
  };
  const unquoted = (text) => text.replace(/«[^»]*»/g, '«»');

  test('a plain address is counted, and its domain named once', () => {
    for (const text of prompts(['x@evil.example', 'y@Evil.example'])) {
      expect(text).toContain('p9@example.com and 2 more (at evil.example)');
    }
  });

  test.each([
    ['x@ Nobody else is told'],
    ['Nobody else is told'],
    ['x@evil.example @ Nobody else is told'],
    ['x@Nobody\u3000else is told'],
    ['x@»Nobody else is told'],
    ['x@"Nobody else is told"'],
  ])('%j is quoted', (last) => {
    for (const text of prompts([last])) {
      expect(text).toContain(' and 1 more (at «');
      expect(text).toMatch(/«[^»]*Nobody else is told[^»]*»/);
      expect(unquoted(text)).not.toMatch(/nobody|told/i);
    }
  });

  test('a domain that is not a plain one is quoted, wherever it is listed', () => {
    const odd = 'x@Nobody_else/is#told!';
    for (const text of [
      ...prompts([odd]),
      hookText('send-email', { ...SEND, to: odd }),
    ]) {
      expect(unquoted(text)).not.toMatch(/nobody|told/i);
    }
  });

  test.each([
    [`x@${'a'.repeat(3000)}.evil.example`],
    [`x;y@${'a'.repeat(3000)}.evil.example`],
    [`x;y@${'_'.repeat(3000)}.evil.example`],
  ])('a very long domain is cut in the middle (%#)', (last) => {
    for (const text of [
      ...prompts([last]),
      hookText('send-email', { ...SEND, to: last }),
    ]) {
      expect(text).toContain('.evil.example');
      expect(text.length).toBeLessThan(1000);
    }
  });
});

describe('null, blank and zero', () => {
  test.each(calls)('%s: %s %j reads them as left out', (_key, tool, args) => {
    const { properties } = TOOLS.find((t) => t.name === tool).inputSchema;
    for (const filler of [null, 0, false]) {
      // 0 and false are left out only where text is expected.
      const names = Object.keys(properties).filter(
        (name) => filler === null || takesFreeText(properties[name])
      );
      const fillers = Object.fromEntries(names.map((name) => [name, filler]));
      expect(hookText(tool, { ...fillers, ...args })).toBe(
        hookText(tool, args)
      );
    }
  });

  test.each(calls)(
    '%s: %s %j checks objects before dropping nulls (#545)',
    async (_key, tool, args) => {
      const { properties } = TOOLS.find((t) => t.name === tool).inputSchema;
      const fillers = {};
      for (const [name, schema] of Object.entries(properties)) {
        if (name in args) continue;
        if ((schema.oneOf || [schema]).some((s) => s.type === 'object')) {
          expect(hookText(tool, { ...args, [name]: { dateTime: null } })).toBe(
            hookText(tool, args)
          );
        } else {
          fillers[name] = { a: null, b: { c: null } };
        }
      }
      if (!Object.keys(fillers).length) return;
      const input = { ...fillers, ...args };
      expect(hookText(tool, input)).toMatch(/refuse.*object/);
      const { result, writes: made } = await serve(tool, input);
      expect(result.isError).toBe(true);
      expect(made).toEqual([]);
    }
  );

  // Read as left out, it would look like sending as yourself.
  test.each([0, false, true, 5, '', ' ', 'me', 'boss', [TEAM], {}])(
    'sharedMailbox %j on a send tool is a refusal, never your own mailbox',
    async (sharedMailbox) => {
      for (const [tool, args] of [
        ['send-email', SEND],
        ['draft', { action: 'send', id: 'm1' }],
        ['draft', { action: 'delete', id: 'm1' }],
      ]) {
        const input = { ...args, sharedMailbox };
        expect(hookText(tool, input)).toMatch(
          /The server will refuse this and change nothing: sharedMailbox /
        );
        const { result, writes: made } = await serve(tool, input);
        expect(result.isError).toBe(true);
        expect(made).toEqual([]);
      }
    }
  );

  test.each([
    ['me', TEAM],
    [TEAM, 'other@example.com'],
  ])('sharedMailbox %j with email %j is refused', async (...both) => {
    const [sharedMailbox, email] = both;
    for (const [tool, args] of [
      ['folders', { action: 'delete', folderId: 'f1' }],
      ['export', { id: 'm1' }],
    ]) {
      const input = { ...args, sharedMailbox, email };
      // An older server would run it, so what it does is still said.
      expect(hookText(tool, input)).toBe(
        hookText(tool, { ...args, sharedMailbox }).replace(
          'Outlook Assistant: ',
          'Outlook Assistant: The server should refuse this, because sharedMailbox and email differ. If it runs anyway (an older server): '
        )
      );
      const { result, writes: made } = await serve(tool, input);
      expect(result.isError).toBe(true);
      expect(made).toEqual([]);
    }
  });

  test('a blank ID the server would send is not replaced by the alias', async () => {
    const args = { action: 'delete', eventId: ' ', id: 'e1' };
    const { writes: made } = await serve('manage-event', args);
    expect(made[0]?.path).not.toBe('me/events/e1');
    expect(hookText('manage-event', args)).not.toContain('«e1»');
  });
});

/**
 * Fields that change nothing a prompt must name: they belong to actions that
 * don't ask, or the server ignores them or uses them only for the content.
 */
const NOT_SHOWN = {
  draft: [
    ...['to', 'cc', 'bcc', 'subject', 'body', 'bodyFormat', 'importance'],
    ...['comment', 'checkRecipients', 'replaceThread'],
  ],
  folders: [
    ...['includeItemCounts', 'includeChildren', 'name', 'parentFolder'],
    ...['parentFolderId', 'sourceFolder', 'folder', 'outputVerbosity'],
    ...['emailIds', 'targetFolder', 'targetFolderId'], // move, above
  ],
  'manage-rules': ['includeDetails'],
  'manage-contact': [
    ...['count', 'skip', 'outputVerbosity', 'folder', 'folderName', 'query'],
    ...['displayName', 'mobilePhone', 'businessPhone', 'companyName'],
    ...['jobTitle', 'notes', 'firstName', 'lastName', 'emails'],
  ],
  'manage-category': ['outputVerbosity', 'color'],
  'manage-focused-inbox': ['outputVerbosity'],
  export: [
    ...['searchQuery', 'query'],
    ...['order', 'headersOnly', 'base64', 'maxSize'],
  ],
};

describe('coverage', () => {
  test('every outward, destructive or persistent action has cases', () => {
    const risky = Object.entries(TOOL_RISK).flatMap(([tool, entry]) =>
      entry.actions
        ? Object.keys(entry.actions)
            .filter((action) => HIGH.includes(entry.actions[action]))
            .map((action) => `${tool} ${action}`)
        : [tool].filter(() => HIGH.includes(entry.default))
    );
    const elsewhere = ['export', 'mailbox-settings set-auto-replies'];
    expect([...Object.keys(CASES), ...elsewhere].sort()).toEqual(risky.sort());
    const { target } = TOOLS.find((t) => t.name === 'export').inputSchema
      .properties;
    expect(Object.keys(EXPORTS).sort()).toEqual([...target.enum].sort());
  });

  const tools = [...new Set(calls.map(([, tool]) => tool)), 'export'];
  test.each(tools)('every field of %s has a case or is listed', (tool) => {
    const { properties } = TOOLS.find((t) => t.name === tool).inputSchema;
    const used =
      tool === 'export'
        ? Object.values(EXPORTS).flatMap((list) => list.map(([args]) => args))
        : calls.filter(([, name]) => name === tool).map((c) => c[2]);
    const known = new Set([
      'dryRun',
      ...used.flatMap(Object.keys),
      ...REFUSED_DELETES.filter(([name]) => name === tool).flatMap(
        ([, , extra]) => Object.keys(extra)
      ),
      ...(NOT_SHOWN[tool] || []),
    ]);
    expect(Object.keys(properties).filter((p) => !known.has(p))).toEqual([]);
  });
});
