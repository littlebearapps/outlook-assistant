/**
 * No argument may move a request to another Graph resource.
 *
 * Every tool and action runs through the real dispatcher and the real Graph
 * client, with only `https.request` stubbed. Ordinary values are sent first,
 * to learn which paths each call uses and where each argument lands in them.
 * Then every free-text argument is replaced with hostile values, and what
 * reaches the network is judged the way the network sees it (parsed URL).
 */
const fs = require('fs');
const https = require('https');
const path = require('path');
const { EventEmitter } = require('events');

jest.mock('https');

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { takenArgs } = require('../helpers/action-args');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);
const HOST = 'graph.microsoft.com';
/** Ordinary values: for the argument under test, and for every other. */
const MARK = 'IDUNDERTEST';
const OTHER = 'OTHERVALUE';

const ANSWER = {
  flag: { flagStatus: 'flagged' },
  id: 'AAMkAGI2THVSAAA=',
  isDraft: true,
  displayName: 'Inbox',
  parentFolderId: null,
  childFolderCount: 0,
  subject: 'Subject',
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

/** Requests as the network would see them. */
let sent = [];

function stubHttps() {
  https.request.mockImplementation((url, options, callback) => {
    const parsed = new URL(url);
    sent.push({
      method: options.method,
      host: parsed.host,
      path: parsed.pathname,
    });
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      process.nextTick(() => {
        callback(res);
        res.emit('data', Buffer.from(JSON.stringify(ANSWER)));
        res.emit('end');
      });
    };
    return req;
  });
}

/** Values that try to climb out of the place an ID has in the path. */
const CLIMBS = [
  '../../contacts',
  'x/../../contacts',
  'x?/../../contacts',
  'x?a=b/../../contacts',
  'x#/../../contacts',
  'x%3F/../../contacts',
  'x%23/../../contacts',
  'x?/%2e%2e/%2e%2e/contacts',
  'x?/.%2E/%2e./contacts',
  'x?/%252e%252e/%252e%252e/contacts',
  'x%2F..%2F..%2Fcontacts',
  'x%252F..%252F..%252Fcontacts',
  'x\\..\\..\\contacts',
  'x?\\..\\..\\contacts',
  'x%5C..%5C..%5Ccontacts',
  'x/.\t./.\t./contacts',
  'x?/.\n./.\r./contacts',
  'x/%09../..%0A/contacts',
  'x/ ../.. /contacts',
  '..',
  '.',
  '..?',
  '..#',
  'x?/..',
  'x/..%zz/../..',
];

/**
 * Odd values that climb nowhere: each is one ID, so it may only appear as one
 * encoded segment, in the place an ordinary ID has.
 */
const ONE_SEGMENT = ['x?y=z', 'x#y', 'a b', '%41', 'x%25y'];

/**
 * Slashes and backslashes, plain and in every kind of encoding. Graph reads
 * an encoded one as the start of another segment, so none may be sent.
 */
const SLASHES = [
  'x/y',
  'x/attachments/y',
  '/x',
  'x/',
  'x//y',
  'x\\y',
  'x%2Fy',
  'x%2fy',
  'x%5Cy',
  'x%252Fy',
  'x%25255cy',
  'x%%32Fy',
  'x%2%46y',
];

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
  if (/dir|path/i.test(name)) return '/refused-before-any-write/x';
  return OTHER;
}

const DROP = {
  draft: ['comment'],
  'manage-contact': ['folderName'],
};
const OVERRIDES = {
  'list-events': { startBefore: '2026-01-02T09:00:00Z' },
  'mailbox-settings': {
    startTime: '09:00',
    endTime: '17:00',
    endDateTime: '2026-01-02T09:00:00Z',
  },
  'access-shared-mailbox': { sharedMailbox: 'team@example.com' },
};

/**
 * Arguments that switch a call to other requests: every preview, and every
 * kind of export and reading mode.
 */
const MODES = {
  export: [
    { target: 'messages' },
    { target: 'conversation' },
    { target: 'mime' },
    { target: 'message', format: 'mime' },
    { target: 'message', includeAttachments: true },
  ],
  'read-email': [{ headersMode: true }],
  'search-emails': [{ deltaMode: true }, { groupByConversation: true }],
};

function modesOf(tool) {
  const modes = [{}, ...(MODES[tool.name] || [])];
  if (tool.inputSchema.properties.dryRun) modes.push({ dryRun: true });
  return modes;
}

function baseArgs(tool, action, only) {
  const args = {};
  const required = tool.inputSchema.required || [];
  for (const [name, schema] of Object.entries(tool.inputSchema.properties)) {
    if (['email', 'sharedMailbox', 'dryRun'].includes(name)) continue;
    if (/dir|path/i.test(name)) continue; // no file writes in this test
    if ((DROP[tool.name] || []).includes(name)) continue;
    if (only && !only.includes(name) && !required.includes(name)) continue;
    args[name] = sampleValue(name, schema);
  }
  if (!only) Object.assign(args, OVERRIDES[tool.name]);
  if (action) args.action = action;
  return takenArgs(tool.name, action, args);
}

/** Free-text arguments, as a function that puts a value in the right shape. */
function textArguments(tool) {
  return Object.entries(tool.inputSchema.properties)
    .filter(([name]) => name !== 'action')
    .map(([name, schema]) => {
      const types = [].concat(schema.type);
      if (types.includes('string') && !schema.enum) return [name, (v) => v];
      if (
        types.includes('array') &&
        schema.items?.type === 'string' &&
        !schema.items.enum
      ) {
        return [name, (v) => [v]];
      }
      return null;
    })
    .filter(Boolean);
}

/** The answer to the last call. */
let answer;
const textOf = (result) => result.content.map((c) => c.text).join('\n');

async function requestsFor(tool, args) {
  sent = [];
  answer = await call({
    method: 'tools/call',
    params: { name: tool.name, arguments: args },
    id: 1,
  });
  return sent;
}

const CASES = [];
for (const tool of TOOLS) {
  if (tool.name === 'auth') continue; // takes no Graph ID
  const actions = tool.inputSchema.properties?.action?.enum || [undefined];
  for (const action of actions) {
    for (const [name, wrap] of textArguments(tool)) {
      CASES.push([
        `${tool.name}${action ? ` action=${action}` : ''} ${name}`,
        tool,
        action,
        name,
        wrap,
      ]);
    }
  }
}

// Exports write to the system's temporary folder unless told otherwise.
useScratchTmpdir();

const originalSharedMode = config.SHARED_MAILBOX_MODE;
const originalTestMode = config.USE_TEST_MODE;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  config.SHARED_MAILBOX_MODE = 'readwrite';
  config.USE_TEST_MODE = false;
  stubHttps();
});

afterEach(() => {
  jest.restoreAllMocks();
  config.SHARED_MAILBOX_MODE = originalSharedMode;
  config.USE_TEST_MODE = originalTestMode;
});

/** Tool/action/argument combinations whose value lands in a request path. */
const landsInPath = new Set();
/** Requests a call made for its other arguments before refusing a slash. */
const sentBeforeRefusal = new Set();

test.each(['$$', '$&', "$'", '$`'])(
  'a shared address containing %s reaches the Inbox unchanged (#543)',
  async (pair) => {
    config.SHARED_MAILBOX_MODE = 'read';
    const sharedMailbox = `aa${pair}bb@example.com`;
    const requests = await requestsFor(
      { name: 'search-emails' },
      { sharedMailbox }
    );
    expect(requests.map((r) => decodeURIComponent(r.path))).toEqual([
      `/v1.0/users/${sharedMailbox}/mailFolders/inbox/messages`,
    ]);
  }
);

test.each(CASES)(
  '%s cannot leave its path',
  async (label, tool, action, name, wrap) => {
    const shape = (request, as = request.path) => `${request.method} ${as}`;

    // With every argument set, and with only this one: some combinations
    // stop before the argument under test is used.
    for (const only of [null, [name]]) {
      for (const mode of modesOf(tool)) {
        if (name in mode) continue;
        const args = { ...baseArgs(tool, action, only), ...mode };
        const send = (value) =>
          requestsFor(tool, { ...args, [name]: wrap(value) });

        const ordinary = await send(MARK);
        const known = new Set(
          [...ordinary, ...(await requestsFor(tool, args))].map((r) => shape(r))
        );
        if (ordinary.some((r) => r.path.includes(MARK))) landsInPath.add(label);

        const strays = [];
        for (const value of CLIMBS) {
          // Refused outright: whatever still goes out must be a request this
          // call also makes for an ordinary value, with no trace of this one.
          for (const request of await send(value)) {
            if (!known.has(shape(request)) || request.host !== HOST) {
              strays.push([value, shape(request)]);
            }
          }
        }
        for (const value of ONE_SEGMENT) {
          const encoded = encodeURIComponent(value);
          for (const request of await send(value)) {
            const asOrdinary = request.path.split(encoded).join(MARK);
            if (
              !known.has(shape(request, asOrdinary)) ||
              request.host !== HOST
            ) {
              strays.push([value, shape(request)]);
            }
          }
        }
        const inPath = ordinary.filter((r) => r.path.includes(MARK));
        for (const value of SLASHES) {
          for (const request of await send(value)) {
            // A name or path of a folder may hold a slash, and looking it up
            // needs requests; the value itself is in none of them.
            if (!known.has(shape(request)) || request.host !== HOST) {
              strays.push([value, shape(request)]);
            }
            if (inPath.length > 0) {
              sentBeforeRefusal.add(`${label}: ${shape(request)}`);
            }
          }
          if (inPath.length > 0 && !/slash|"\/"/.test(textOf(answer))) {
            strays.push([value, 'no refusal', textOf(answer)]);
          }
          if (inPath.length > 0 && !/Next step/.test(textOf(answer))) {
            strays.push([value, 'no next step', textOf(answer)]);
          }
        }
        expect({ mode, strays }).toEqual({ mode, strays: [] });
      }
    }
  }
);

test('a slash in an ID stops the call before anything is sent for it', () => {
  expect([...sentBeforeRefusal].sort()).toEqual([
    // Reads the target folder first: other messages in the list may be fine
    'folders action=move emailIds: GET /v1.0/me/mailFolders/OTHERVALUE',
  ]);
});

test('the sweep covers the arguments that reach a path', () => {
  expect([...landsInPath].sort()).toMatchInlineSnapshot(`
    [
      "access-shared-mailbox folderId",
      "apply-category action=add messageId",
      "apply-category action=add messageIds",
      "apply-category action=remove messageId",
      "apply-category action=remove messageIds",
      "apply-category action=set messageId",
      "apply-category action=set messageIds",
      "attachments action=download attachmentId",
      "attachments action=download messageId",
      "attachments action=list messageId",
      "attachments action=view attachmentId",
      "attachments action=view messageId",
      "draft action=delete id",
      "draft action=forward id",
      "draft action=reply id",
      "draft action=reply-all id",
      "draft action=send id",
      "draft action=update id",
      "export id",
      "folders action=create parentFolderId",
      "folders action=delete folderId",
      "folders action=move emailIds",
      "folders action=move targetFolderId",
      "folders action=stats folderId",
      "manage-category action=delete categoryId",
      "manage-category action=delete id",
      "manage-category action=set id",
      "manage-category action=update id",
      "manage-contact action=delete id",
      "manage-contact action=get id",
      "manage-contact action=list folder",
      "manage-contact action=update id",
      "manage-event action=cancel eventId",
      "manage-event action=cancel id",
      "manage-event action=decline eventId",
      "manage-event action=decline id",
      "manage-event action=delete eventId",
      "manage-event action=delete id",
      "manage-event action=update eventId",
      "read-email id",
      "update-email action=complete id",
      "update-email action=complete ids",
      "update-email action=flag id",
      "update-email action=flag ids",
      "update-email action=mark-read id",
      "update-email action=mark-unread id",
      "update-email action=unflag id",
      "update-email action=unflag ids",
    ]
  `);
});

test('every ID in a path is put there with idSegment', () => {
  // The sweep can't see IDs that come from a Graph answer, so read the source
  // of the tool modules. (`utils` holds the client, which encodes for itself.)
  const root = path.join(__dirname, '../..');
  const tracked = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter(
      ({ name }) => !/^\.|^(node_modules|test|coverage|utils)$/.test(name)
    )
    .flatMap(({ name }) =>
      fs
        .readdirSync(path.join(root, name))
        .filter((file) => file.endsWith('.js'))
        .map((file) => `${name}/${file}`)
    );
  const bare =
    /\/(?:mailFolders|childFolders|messages|attachments|events|calendars|masterCategories|overrides|contactFolders|contacts|messageRules)\/\$\{(?!idSegment\()/;
  const found = tracked.flatMap((file) =>
    fs
      .readFileSync(path.join(root, file), 'utf8')
      .split('\n')
      .filter((line) => bare.test(line))
      .map((line) => `${file}: ${line.trim()}`)
  );
  expect(tracked).toContain('email/draft.js');
  expect(found).toEqual([
    // Text in a preview, and a constant from our own table
    'calendar/update.js: `Would PATCH \\`me/events/${eventId}\\` with:`,',
    'folder/resolve.js: `${buildMailboxPrefix(mailbox)}/mailFolders/${WELL_KNOWN[alias]}`,',
  ]);
});
