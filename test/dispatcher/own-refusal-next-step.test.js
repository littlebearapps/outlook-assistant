/**
 * Our own refusals say what to do next (#416).
 *
 * `ownError` and `DraftGuardError` carry text we wrote, shown to the caller
 * as it is (#408). The v3.14.3 live test found "is not a draft, so draft
 * action=send refused it" with no `Next step:` line. Three guards:
 * - every `ownError(...)` and `new DraftGuardError(...)` in the server source
 *   passes a next step;
 * - through the dispatcher, against a Graph that answers but holds no draft
 *   and no folder, every tool result that shows an `ownError` (or a draft
 *   refusal) carries that refusal's own next step;
 * - missing arguments and recipient refusals also give a next step (#608).
 */
const fs = require('fs');
const path = require('path');

/** Every ownError made during the current call. */
const mockMade = [];

jest.mock('../../utils/graph-failure', () => {
  const actual = jest.requireActual('../../utils/graph-failure');
  return {
    ...actual,
    ownError: (...args) => {
      const error = actual.ownError(...args);
      mockMade.push(error);
      return error;
    },
  };
});

/** A message that is not a draft; every listing is empty. */
const MOCK_OK = {
  id: 'AAMkAGI2THVSAAA=',
  isDraft: false,
  subject: 'Weekly newsletter',
  displayName: 'Inbox',
  parentFolderId: null,
  childFolderCount: 0,
  receivedDateTime: '2026-01-01T09:00:00Z',
  from: { emailAddress: { address: 'a@example.com', name: 'A' } },
  toRecipients: [{ emailAddress: { address: 'a@example.com' } }],
  ccRecipients: [],
  bccRecipients: [],
  body: { contentType: 'text', content: 'hello' },
  start: { dateTime: '2026-01-01T09:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-01-01T10:00:00', timeZone: 'UTC' },
  attendees: [],
  value: [],
};

jest.mock('../../utils/graph-api', () => {
  const actual = jest.requireActual('../../utils/graph-api');
  const { batchThrough } = require('../helpers/graph-batch');
  const callGraphAPI = jest.fn(() => Promise.resolve({ ...MOCK_OK }));
  return {
    ...actual,
    callGraphAPI,
    callGraphAPIPaginated: jest.fn(() => Promise.resolve({ value: [] })),
    callGraphAPIBatch: jest.fn(batchThrough(callGraphAPI)),
    callGraphAPIRaw: jest.fn(() =>
      Promise.resolve(
        Buffer.from('Subject: s\r\nMessage-ID: <m@example.com>\r\n\r\nbody')
      )
    ),
  };
});

// The bare auth actions must never read or finish a real sign-in (#608).
jest.mock('../../auth/pending-code');
jest.mock('../../auth/device-code');
jest.mock('../../utils/mock-data', () => ({ getMockMimeContent: () => '' }));

const { createRequestHandler } = require('../../request-handler');
const {
  callGraphAPI,
  callGraphAPIRaw,
  callGraphAPIPaginated,
} = require('../../utils/graph-api');
const { TOOLS } = require('../../tools');
const { takenArgs } = require('../helpers/action-args');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const { ruleFolderNextStep } = require('../../rules/rule-builder');
const { tokenStorage } = require('../../auth');

const ROOT = path.join(__dirname, '..', '..');

/** Server source files: everything but tests, scripts, docs and deps. */
function sourceFiles(dir = ROOT) {
  const skip = new Set([
    'node_modules',
    'test',
    'coverage',
    'scripts',
    'plugins',
    'docs',
  ]);
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** The text of each call `name(...)` in `source`, parentheses balanced. */
function callsOf(source, name) {
  const calls = [];
  let at = source.indexOf(name);
  while (at !== -1) {
    let depth = 0;
    let end = at + name.length - 1; // the opening "("
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    calls.push(source.slice(at, end + 1));
    at = source.indexOf(name, end);
  }
  return calls;
}

describe('own refusals carry a next step (static)', () => {
  const files = sourceFiles();
  const sources = files.map((f) => [
    path.relative(ROOT, f),
    fs.readFileSync(f, 'utf8'),
  ]);

  test('finds the refusal sites', () => {
    // The folder resolver's refusals go through `resolverError(kind, …)`,
    // which always sets the step for `kind` (#416, live F5).
    const count = sources.reduce(
      (n, [, source]) =>
        n +
        callsOf(source, 'ownError(').length +
        callsOf(source, ' resolverError(').length,
      0
    );
    expect(count).toBeGreaterThanOrEqual(15);
  });

  test('every resolverError(...) names a step kind folderNextStep knows', () => {
    const source = fs.readFileSync(
      path.join(ROOT, 'folder', 'resolve.js'),
      'utf8'
    );
    const made = callsOf(source, ' resolverError(').filter(
      (call) => !/^ resolverError\(\s*kind/.test(call)
    );
    expect(made.length).toBeGreaterThanOrEqual(8);
    for (const call of made) {
      expect(call).toMatch(
        /^ resolverError\(\s*'(list|pathOrId|ambiguous|idOnly|blankPart|walk)'/
      );
    }
  });

  test.each(sources)('%s: every ownError(...) passes nextStep', (_f, src) => {
    const missing = callsOf(src, 'ownError(').filter(
      (call) => !/\bnextStep\b/.test(call)
    );
    expect(missing).toEqual([]);
  });

  test('every new DraftGuardError(...) passes a *_NEXT_STEP or *NextStep(...)', () => {
    const source = fs.readFileSync(
      path.join(ROOT, 'email', 'draft.js'),
      'utf8'
    );
    const made = callsOf(source, 'new DraftGuardError(');
    expect(made.length).toBeGreaterThanOrEqual(2);
    for (const call of made) {
      // A step that names the shared mailbox is built per call (#422).
      expect(call).toMatch(
        /,\s*(?:[A-Z_]+_NEXT_STEP|[a-z]\w*NextStep\(\w*\))\s*\)$/
      );
    }
  });
});

/** A plausible value for a schema property, so validation passes. */
function sampleValue(name, schema) {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'boolean') return false;
  if (type === 'number' || type === 'integer') return schema.minimum ?? 1;
  if (type === 'array') {
    return [sampleValue(name, schema.items || { type: 'string' })];
  }
  if (type === 'object') return {};
  if (/mail|recipient|attendee|^to$|^cc$|^bcc$/i.test(name)) {
    return 'a@example.com';
  }
  if (/date|time|start|end|after|before/i.test(name)) {
    return '2026-01-01T09:00:00Z';
  }
  if (/dir|path/i.test(name)) return require('os').tmpdir();
  return 'x';
}

/** Arguments that would contradict each other, or the generic sample gets wrong. */
const SKIP = ['email', 'sharedMailbox', 'kqlQuery', 'dryRun'];
const DROP = { draft: ['comment'], 'manage-contact': ['folderName'] };
const OVERRIDES = {
  'list-events': { startBefore: '2026-01-02T09:00:00Z' },
  'mailbox-settings': { startTime: '09:00', endTime: '17:00' },
};

/**
 * Arguments for one tool/action. Folder names are `folder` ("x": the
 * resolver walks an empty mailbox and finds nothing; "A//B": an invalid
 * path). With `omitIds`, every `…Id` argument is left out, so names are
 * resolved rather than IDs used.
 */
function argsFor(tool, action, { omitIds, folder }) {
  const args = {};
  const drop = DROP[tool.name] || [];
  for (const [name, schema] of Object.entries(
    tool.inputSchema?.properties || {}
  )) {
    if (SKIP.includes(name) || drop.includes(name)) continue;
    if (omitIds && /id$/i.test(name)) continue;
    args[name] = sampleValue(name, schema);
    if (/folder/i.test(name) && typeof args[name] === 'string') {
      args[name] = folder;
    }
  }
  Object.assign(args, OVERRIDES[tool.name]);
  if (action) args.action = action;
  return takenArgs(tool.name, action, args);
}

const cases = [];
for (const tool of TOOLS) {
  if (tool.name === 'auth') continue;
  const actions = tool.inputSchema?.properties?.action?.enum || [undefined];
  for (const action of actions) {
    const label = action ? `${tool.name} action=${action}` : tool.name;
    for (const variant of [
      { omitIds: false, folder: 'x' },
      { omitIds: true, folder: 'x' },
      { omitIds: true, folder: 'A//B' },
    ]) {
      const ids = variant.omitIds ? 'no IDs' : 'IDs';
      cases.push([
        `${label}, ${ids}, folder "${variant.folder}"`,
        tool,
        action,
        variant,
      ]);
    }
  }
}

const call = createRequestHandler(TOOLS);

useScratchTmpdir(); // exports with no path given go there

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(tokenStorage, 'getTokens').mockResolvedValue(null);
  mockMade.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
});

/**
 * Cases that must show one of our own refusals, so the sweep can't pass by
 * reaching none of them. Checked per case, so `-t` filtering still works.
 */
const MUST_SHOW = new Set([
  'search-emails, no IDs, folder "x"',
  'search-emails, no IDs, folder "A//B"',
  'draft action=update, IDs, folder "x"',
  'draft action=send, IDs, folder "x"',
  'draft action=delete, IDs, folder "x"',
  ...['create', 'move', 'stats', 'delete'].flatMap((action) => [
    `folders action=${action}, no IDs, folder "x"`,
    `folders action=${action}, no IDs, folder "A//B"`,
  ]),
  'manage-rules action=create, no IDs, folder "x"',
  'manage-rules action=create, no IDs, folder "A//B"',
]);

/** Steps a handler deliberately shows in place of the resolver's own. */
const REPLACEMENT_STEPS = [
  ruleFolderNextStep(['moveToFolder']),
  ruleFolderNextStep(['copyToFolder']),
  ruleFolderNextStep(['moveToFolder', 'copyToFolder']),
];

const NOT_A_DRAFT_STEP = 'Next step: To send a new message, use `send-email`.';

test('MUST_SHOW names real cases', () => {
  const labels = new Set(cases.map(([label]) => label));
  for (const label of MUST_SHOW) {
    expect({ label, real: labels.has(label) }).toEqual({ label, real: true });
  }
});

describe('own refusals reach the caller with their next step (dispatcher)', () => {
  test.each(cases)('%s', async (label, tool, action, variant) => {
    const result = await call({
      method: 'tools/call',
      params: { name: tool.name, arguments: argsFor(tool, action, variant) },
      id: 1,
    });
    const text = (result.content || []).map((c) => c.text || '').join('\n');
    // An own refusal is shown by its message (a refused rule names which
    // folder first: "Target folder …"), or by its next step.
    const surfaced = mockMade.filter((e) => {
      const lead = e.message.split('\n')[0];
      return (
        text.includes(lead) ||
        text.includes(lead.replace(/^Folder /, 'Target folder ')) ||
        (e.nextStep && text.includes(e.nextStep))
      );
    });
    const draftRefusal = text.includes('is not a draft');
    expect({ label, shows: surfaced.length > 0 || draftRefusal }).toEqual({
      label,
      shows: MUST_SHOW.has(label) || surfaced.length > 0 || draftRefusal,
    });
    if (draftRefusal) {
      expect({ label, isError: result.isError }).toEqual({
        label,
        isError: true,
      });
      expect({ label, text }).toEqual({
        label,
        text: expect.stringContaining(`\n\n${NOT_A_DRAFT_STEP}`),
      });
      return;
    }
    if (surfaced.length === 0) return;
    if (result.isError) {
      // The refusal's own next step (or a documented replacement), not
      // just any "Next step:" line.
      const steps = [
        ...surfaced.map((e) => e.nextStep),
        ...REPLACEMENT_STEPS,
      ].filter(Boolean);
      const hasOwn = steps.some((step) =>
        text.includes(`\n\nNext step: ${step}`)
      );
      expect({ label, text, hasOwn }).toEqual({ label, text, hasOwn: true });
    } else {
      // Shown as a warning in a result that went through: the refusal's
      // next step goes with it.
      for (const error of surfaced) {
        expect({ label, text }).toEqual({
          label,
          text: expect.stringContaining(error.nextStep),
        });
      }
    }
  });
});

test('draft update/send/delete on a received message say what to do instead', async () => {
  for (const action of ['update', 'send', 'delete']) {
    const result = await call({
      method: 'tools/call',
      params: {
        name: 'draft',
        arguments: {
          action,
          id: 'AAMk-received',
          ...(action === 'update' && { subject: 'S' }),
        },
      },
      id: 1,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      `is not a draft, so draft action=${action} refused it`
    );
    expect(result.content[0].text).toContain(
      'Next step: To send a new message, use `send-email`.'
    );
  }
});

// #608: exercise required fields checked in handlers as well as in schemas.
// An action alone is valid for some tools (e.g. draft create).
const run = (name, args) =>
  call({ method: 'tools/call', params: { name, arguments: args } });

const bareCalls = TOOLS.flatMap(({ name, inputSchema }) => {
  const { properties, required = [] } = inputSchema;
  const key = properties.target ? 'target' : 'action';
  const calls = [
    {},
    ...(properties[key]?.enum || []).map((value) => ({ [key]: value })),
  ];
  const empty = Object.fromEntries(
    required.map((field) => [
      field,
      properties[field].type === 'array' ? [] : '',
    ])
  );
  return calls.flatMap((args) => {
    const variants = [[name, args]];
    if (required.some((field) => !(field in args))) {
      variants.push([name, { ...empty, ...args }]);
    }
    return variants;
  });
});

test.each(bareCalls)(
  '%s %j with missing or empty arguments',
  async (name, args) => {
    const result = await run(name, args);
    if (result.isError) {
      expect(result.content[0].text).toMatch(/^Next step: \S/m);
    }
  }
);

const event = {
  subject: 'Plans',
  start: '2027-01-01T10:00:00',
  end: '2027-01-01T11:00:00',
};
const hours = { action: 'set-working-hours' };

// Give earlier checks enough to reach the next required field.
test.each([
  ...['update', 'send', 'delete', 'reply', 'reply-all', 'forward'].map(
    (action) => ['draft', { action, id: '' }, /ID \(id\) is required/]
  ),
  ['draft', { action: 'forward', id: 'm', to: '' }, /recipient/i],
  ...['reply', 'reply-all', 'forward'].map((action) => [
    'draft',
    { action, id: 'm', to: 'a@example.com', comment: 'Hi', body: 'Hello' },
    /Cannot use both comment and body/,
  ]),
  ['access-shared-mailbox', { sharedMailbox: 'me' }, /another mailbox/],
  ...['dueDateTime', 'startDateTime'].map((field) => [
    'update-email',
    { action: 'flag', id: 'm', [field]: '2027-01-01' },
    new RegExp(`Invalid ${field}`),
  ]),
  [
    'manage-event',
    { action: 'update', id: 'e', reminderMinutesBeforeStart: -1 },
    /Invalid reminderMinutesBeforeStart/,
  ],
  ['search-emails', { conversationId: 'c' }, /No messages found/],
  [
    'export',
    { target: 'conversation', conversationId: 'c' },
    /No messages found/,
  ],
  ['export', { target: 'mime', id: 'm', maxSize: 1 }, /MIME Content Too Large/],
  ['draft', { action: 'update', id: 'd' }, /nothing to change/],
  ...['update', 'cancel', 'decline', 'delete'].map((action) => [
    'manage-event',
    { action, eventId: '' },
    /eventId/,
  ]),
  ['manage-event', { action: 'update', id: 'e' }, /No fields/],
  ['manage-event', { action: 'update', id: 'e', attendees: [''] }, /attendee/],
  ['create-event', { ...event, attendees: [{ email: '' }] }, /attendee/],
  ...['update', 'set', 'delete'].map((action) => [
    'manage-category',
    { action, id: '' },
    /Category ID/,
  ]),
  ['manage-category', { action: 'update', id: 'c' }, /displayName/],
  ['manage-category', { action: 'create', displayName: '' }, /displayName/],
  ...['set', 'add', 'remove'].map((action) => [
    'apply-category',
    { action, categories: ['Red'] },
    /messageId/,
  ]),
  ...['add', 'remove'].map((action) => [
    'apply-category',
    { action, categories: [], messageId: 'm' },
    /empty/,
  ]),
  ['mailbox-settings', hours, /startTime/],
  ['mailbox-settings', { ...hours, startTime: '25:01' }, /startTime/],
  ['mailbox-settings', { ...hours, endTime: 'late' }, /endTime/],
  [
    'mailbox-settings',
    { ...hours, daysOfWeek: ['someday'] },
    /daysOfWeek\[0\]/,
  ],
  ['folders', { action: 'move', emailIds: 'm' }, /Target folder/],
  [
    'folders',
    { action: 'move', emailIds: ' , ', targetFolder: 'Inbox' },
    /IDs/,
  ],
  ['manage-rules', { action: 'create', name: 'Plans' }, /condition/],
  [
    'manage-rules',
    { action: 'create', name: 'Plans', sentToMe: true },
    /action/,
  ],
  ['manage-rules', { action: 'reorder', ruleId: 'r' }, /sequence/],
  ['manage-rules', { action: 'update', ruleId: 'r' }, /No changes/],
  ['manage-contact', { action: 'update', id: 'c' }, /Nothing to update/],
  [
    'manage-contact',
    { action: 'create', displayName: '  ', lastName: '\t' },
    /displayName/,
  ],
  ...['view', 'download'].map((action) => [
    'attachments',
    { action, messageId: 'm', attachmentId: '' },
    /attachmentId/,
  ]),
])('%s %j explains the refusal', async (name, args, reason) => {
  if (args.ruleId === 'r' && args.action === 'update') {
    callGraphAPIPaginated.mockResolvedValueOnce({
      value: [{ id: 'r', displayName: 'Plans' }],
    });
  }
  const result = await run(name, args);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(reason);
  expect(result.content[0].text).toMatch(/^Next step: \S/m);
});

test('a delta token for a different mailbox', async () => {
  jest.replaceProperty(require('../../config'), 'SHARED_MAILBOX_MODE', 'read');
  const result = await run('search-emails', {
    deltaMode: true,
    deltaToken:
      'https://graph.microsoft.com/v1.0/users/a@example.com/messages/delta?$deltatoken=a',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/mailbox mismatch/);
  expect(result.content[0].text).toMatch(/^Next step: .*deltaToken/m);
});

test.each([
  ['fileAttachment', /No content/],
  ['itemAttachment', /embedded item/],
  ['unknown', /Unknown attachment type/],
])('cannot download a %s', async (type, reason) => {
  callGraphAPI.mockResolvedValueOnce({
    '@odata.type': `#microsoft.graph.${type}`,
  });
  const result = await run('attachments', {
    action: 'download',
    messageId: 'm',
    attachmentId: 'a',
  });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(reason);
  expect(result.content[0].text).toMatch(/^Next step: .*Outlook/m);
});

test.each([
  ['attachments', { action: 'view', messageId: 'm', attachmentId: 'a' }],
  ['attachments', { action: 'download', messageId: 'm', attachmentId: 'a' }],
  ['read-email', { id: 'm', headersMode: true }],
  ['export', { target: 'message', id: 'm' }],
  ['export', { target: 'mime', id: 'm' }],
])('%s %j when the requested item is missing', async (name, args) => {
  if (args.target === 'mime') {
    // The download itself now refuses an empty message (#560).
    jest.replaceProperty(require('../../config'), 'USE_TEST_MODE', true);
    callGraphAPIRaw.mockImplementationOnce(
      jest.requireActual('../../utils/graph-api').callGraphAPIRaw
    );
  } else {
    callGraphAPI.mockResolvedValueOnce(null);
  }
  const result = await run(name, args);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(
    args.target === 'mime' ? /empty message/ : /not found|Failed to retrieve/
  );
  expect(result.content[0].text).toMatch(
    args.target === 'mime'
      ? /^Next step: Retry.*Outlook/m
      : /^Next step: .*search-emails/m
  );
});

const client = '11111111-2222-3333-4444-555555555555';
test.each([
  ['bad', '', /not a valid Azure/],
  [client, 'configured', /takes precedence/],
  [client, '', /could not save/],
  [undefined, '', /not configured/],
  [undefined, 'configured', /Device Code Authentication Failed/],
])(
  'auth refuses clientId %s with env %s',
  async (clientId, configured, reason) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      HOME: path.join(require('os').tmpdir(), 'missing'),
      OUTLOOK_CLIENT_ID: configured,
      MS_CLIENT_ID: '',
    });
    require('../../auth/device-code').initiateDeviceCodeFlow.mockRejectedValue(
      new Error('offline')
    );
    const result = await run('auth', {
      action: 'authenticate',
      method: 'device-code',
      force: true,
      clientId,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(reason);
    expect(result.content[0].text).toMatch(/^Next step: \S/m);
  }
);

describe('recipient allowlist refusals are final (#608)', () => {
  const to = 'a@example.com';
  const saved = process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  beforeEach(() => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'elsewhere.test';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
    else process.env.OUTLOOK_ALLOWED_RECIPIENTS = saved;
  });

  function expectUserDecision(text) {
    expect(text).toMatch(/^Next step: .*tell the user.*do not .*around/im);
    expect(text).toMatch(/let them decide/i);
    expect(text).toMatch(
      /Only (the user|they) can change OUTLOOK_ALLOWED_RECIPIENTS in the server configuration/i
    );
    expect(text).toMatch(/restart/i);
    expect(text).toMatch(/another way to reach these recipients/i);
    expect(text).not.toMatch(
      /add .* to OUTLOOK_ALLOWED_RECIPIENTS|configure via/i
    );
  }

  test('an unreadable reply recipient list also stops the call', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ id: 'r' })
      .mockRejectedValueOnce(new Error('offline'));
    const result = await run('draft', { action: 'reply', id: 'm' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not be checked/);
    expectUserDecision(result.content[0].text);
    expect(result.content[0].text).toMatch(/recipient check failed/i);
    expect(result.content[0].text).not.toMatch(/recipients were refused/i);
  });

  const previews = [
    ['send-email', { to, subject: 'Plans', body: 'Hello' }],
    ['draft', { action: 'create', to }],
    ['create-event', { ...event, attendees: [to] }],
    ['manage-event', { action: 'update', id: 'e', attendees: [to] }],
    [
      'manage-rules',
      { action: 'create', name: 'Plans', sentToMe: true, forwardTo: to },
    ],
    ['manage-rules', { action: 'update', ruleId: 'r', redirectTo: to }],
  ];

  test.each([
    ...previews,
    ...previews.map(([name, args]) => [name, { ...args, dryRun: true }]),
    ['draft', { action: 'update', id: 'd', to }],
    ['draft', { action: 'forward', id: 'm', to }],
    ['draft', { action: 'reply', id: 'm', cc: to }],
    ['draft', { action: 'reply', id: 'm' }],
    ['draft', { action: 'reply-all', id: 'm' }],
    ['draft', { action: 'send', id: 'd' }],
  ])('%s %j', async (name, args) => {
    if (args.action === 'send') {
      callGraphAPI.mockResolvedValueOnce({
        ...MOCK_OK,
        isDraft: true,
        from: null,
      });
    }
    const result = await run(name, args);
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
    expect(text).toContain(to);
    expectUserDecision(text);
    expect(text).toMatch(/which recipients were refused/i);
    if (args.action === 'send') {
      expect(text).toMatch(/the user can choose to remove/i);
    }
    if (args.action === 'reply' || args.action === 'reply-all') {
      expect(text).toMatch(/the user can choose.*sender/i);
    }
  });
});
