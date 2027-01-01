/**
 * OUTLOOK_SHARED_MAILBOX=read lets the server read shared mailboxes and never
 * change them, whatever the token allows.
 *
 * The sweep is built from the published schemas and the risk map: every tool
 * that takes a mailbox, with every action and each name for the mailbox, runs
 * through the dispatcher and the real Graph client against a stub that accepts
 * every write. A new tool or action has no arguments in ARGS and fails until
 * it gets some, and arguments that don't reach its write when changes are
 * allowed fail too, so a new writer can't pass by accident.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const {
  classify,
  supportsDryRun,
  TOOL_RISK,
} = require('../../utils/risk-classes');
const { startGraphStub, answerEach } = require('../helpers/graph-stub');

const SHARED = 'team@example.com';
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-read-'));

const compose = { to: 'a@example.com', subject: 's', body: 'b' };
const files = { outputDir: OUT };

/** Arguments that take each call all the way, by tool and action. */
const ARGS = {
  'send-email': [compose, { ...compose, checkRecipients: true }],
  'draft create': [compose, { ...compose, checkRecipients: true }],
  'draft update': [{ id: 'm', subject: 'New' }],
  'draft send': [{ id: 'm' }],
  'draft delete': [{ id: 'm' }],
  'draft reply': [{ id: 'm', comment: 'Hi' }],
  'draft reply-all': [{ id: 'm', comment: 'Hi' }],
  'draft forward': [{ id: 'm', to: 'a@example.com' }],
  'update-email mark-read': [{ id: 'm' }],
  'update-email mark-unread': [{ id: 'm' }],
  'update-email flag': [
    { id: 'm' },
    { ids: ['m', 'm2'], dueDateTime: '2026-03-01T09:00:00Z' },
  ],
  'update-email unflag': [{ id: 'm' }, { ids: ['m', 'm2'] }],
  'update-email complete': [{ id: 'm' }, { ids: ['m', 'm2'] }],
  'apply-category set': [
    { messageId: 'm', categories: ['Red'] },
    { messageIds: ['m', 'm2'], categories: [] },
  ],
  'apply-category add': [{ messageId: 'm', categories: ['Red'] }],
  'apply-category remove': [{ messageId: 'm', categories: ['Blue'] }],
  'folders list': [{}, { includeItemCounts: true, includeChildren: true }],
  'folders stats': [{ folder: 'Projects' }, { folderId: 'f' }],
  'folders create': [
    { name: 'New' },
    { name: 'New', parentFolder: 'Projects' },
    { name: 'New', parentFolderId: 'f' },
  ],
  'folders move': [
    { emailIds: 'm', targetFolder: 'Projects' },
    { emailIds: 'm,m2', targetFolderId: 'f' },
  ],
  'folders delete': [{ folderName: 'Projects' }, { folderId: 'f' }],
  'search-emails': [
    {},
    { query: 'hello' },
    { from: 'a@example.com', folder: 'Projects' },
    { searchExpression: 'subject:hello', searchAllFolders: true },
    { deltaMode: true },
    { groupByConversation: true },
    { conversationId: 'c' },
    { internetMessageId: '<a@example.com>' },
  ],
  'read-email': [{ id: 'm' }, { id: 'm', headersMode: true }],
  'attachments list': [{ messageId: 'm' }],
  'attachments view': [{ messageId: 'm', attachmentId: 'a' }],
  'attachments download': [{ messageId: 'm', attachmentId: 'a', ...files }],
  export: [
    { target: 'message', id: 'm', format: 'json', ...files },
    { target: 'mime', id: 'm', ...files },
    { target: 'messages', emailIds: ['m', 'm2'], ...files },
    { target: 'messages', searchQuery: { folder: 'Projects' }, ...files },
    { target: 'conversation', conversationId: 'c', ...files },
  ],
  'access-shared-mailbox': [
    {},
    { folder: 'Projects' },
    { folderId: 'f' },
    { listFolders: true },
  ],
};

/** Not `read` in the risk map, but the only thing they write is local files. */
const READS_MAILBOX = new Set(['export', 'attachments download']);
/** Refused in `read` mode with the advice about sending, as in `readwrite`. */
const SENDERS = new Set(['send-email', 'draft']);

const TOOLS_WITH_MAILBOX = TOOLS.filter(
  (tool) => tool.inputSchema.properties.sharedMailbox
);
/** The names a tool takes the mailbox under. */
const mailboxNames = ({ inputSchema: { properties } }) =>
  Object.keys(properties).filter(
    (name) =>
      name === 'sharedMailbox' ||
      /^Alias for `sharedMailbox`/.test(properties[name].description)
  );

/** Every tool, action (also left out, where it may be) and mailbox name. */
const CASES = TOOLS_WITH_MAILBOX.flatMap((tool) => {
  const { properties, required = [] } = tool.inputSchema;
  const actions = [...(properties.action?.enum || [undefined])];
  if (properties.action && !required.includes('action')) {
    actions.push(undefined);
  }
  return actions.flatMap((action) =>
    mailboxNames(tool).map((mailboxName) => {
      const runs = action ?? TOOL_RISK[tool.name].defaultAction;
      const key = runs ? `${tool.name} ${runs}` : tool.name;
      return {
        label: `${key}${runs && !action ? ' (left out)' : ''} by ${mailboxName}`,
        key,
        tool: tool.name,
        action,
        mailboxName,
        reads: classify(tool.name, action) === 'read' || READS_MAILBOX.has(key),
      };
    })
  );
});

const READS = CASES.filter((c) => c.reads);
const WRITES = CASES.filter((c) => !c.reads);

/** The calls a case makes: its arguments, each as a dry run too if it has one. */
function callsOf(c, mailbox = SHARED) {
  const base = {
    ...(c.action && { action: c.action }),
    [c.mailboxName]: mailbox,
  };
  return (ARGS[c.key] || []).flatMap((args) => {
    const call = { ...base, ...args };
    return supportsDryRun(c.tool, c.action)
      ? [call, { ...call, dryRun: true }]
      : [call];
  });
}

const person = (address) => ({ emailAddress: { name: 'A', address } });
const message = (id) => ({
  id,
  '@odata.etag': 'W/"1"',
  subject: 'Hello',
  isDraft: true,
  conversationId: 'c',
  internetMessageId: '<a@example.com>',
  receivedDateTime: '2026-01-01T00:00:00Z',
  sentDateTime: '2026-01-01T00:00:00Z',
  from: person(SHARED),
  sender: person(SHARED),
  toRecipients: [person('a@example.com')],
  ccRecipients: [],
  bccRecipients: [],
  categories: ['Blue'],
  flag: { flagStatus: 'flagged' },
  body: { contentType: 'text', content: 'Hello' },
  bodyPreview: 'Hello',
  internetMessageHeaders: [{ name: 'Received', value: 'x' }],
  parentFolderId: 'f',
});
const FOLDER = {
  id: 'f',
  displayName: 'Projects',
  parentFolderId: 'root',
  childFolderCount: 0,
  totalItemCount: 1,
  unreadItemCount: 0,
};
const ATTACHMENT = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a',
  name: 'a.txt',
  contentType: 'text/plain',
  size: 2,
  isInline: false,
  contentBytes: Buffer.from('hi').toString('base64'),
};

/** Graph for a mailbox with one folder, accepting every write. */
function graph({ method, path: full }) {
  const rest = full.replace(/^(me|users\/[^/]+)\/?/, '');
  if (method === 'DELETE') return { status: 204 };
  if (/getMailTips$/.test(rest)) {
    return {
      status: 200,
      body: { value: [person('a@example.com')] },
    };
  }
  if (/(sendMail|\/send)$/.test(rest)) return { status: 202 };
  if (method !== 'GET') return { status: 201, body: message('new') };
  if (rest === '') {
    return { status: 200, body: { id: 'u', mail: 'me@example.com' } };
  }
  if (/attachments\/a$/.test(rest)) return { status: 200, body: ATTACHMENT };
  if (/attachments$/.test(rest)) {
    return { status: 200, body: { value: [ATTACHMENT] } };
  }
  if (/messages(\/delta(\(\))?)?$/.test(rest)) {
    return {
      status: 200,
      body: {
        value: [message('m'), message('m2')],
        ...(/delta/.test(rest) && {
          '@odata.deltaLink': `https://graph.microsoft.com/v1.0/${full}?$deltatoken=x`,
        }),
      },
    };
  }
  if (/messages\/[^/]+$/.test(rest)) {
    return { status: 200, body: message(rest.split('/').pop()) };
  }
  if (/masterCategories$/.test(rest)) {
    return { status: 200, body: { value: [] } };
  }
  if (/childFolders$/.test(rest)) return { status: 200, body: { value: [] } };
  if (/mailFolders$/.test(rest)) {
    return { status: 200, body: { value: [FOLDER] } };
  }
  const folder = /mailFolders\/([^/]+)$/.exec(rest);
  if (folder) {
    const id = folder[1];
    return {
      status: 200,
      body: id === 'f' ? FOLDER : { ...FOLDER, id: `known-${id}` },
    };
  }
  return { status: 404, body: { error: { code: 'ErrorItemNotFound' } } };
}

const dispatch = createRequestHandler(TOOLS);
let stub;
let sent;
let signIn;
const saved = { mode: config.SHARED_MAILBOX_MODE, readOnly: config.READ_ONLY };

beforeEach(async () => {
  sent = [];
  // Every request, with those inside a `$batch` taken apart.
  const answer = answerEach((request) => {
    sent.push(`${request.method} ${request.path}`);
    return graph(request);
  });
  stub = await startGraphStub((req, res) => {
    if (/\$value$/.test(req.path)) {
      sent.push(`${req.method} ${req.path}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('Subject: Hello\r\n\r\nHello');
      return;
    }
    answer(req, res);
  });
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  config.SHARED_MAILBOX_MODE = saved.mode;
  config.READ_ONLY = saved.readOnly;
  jest.restoreAllMocks();
  await stub.stop();
});

afterAll(() => {
  fs.rmSync(OUT, { recursive: true, force: true });
});

/** One call: its text, whether it failed, and what reached Graph. */
async function run(mode, tool, args) {
  config.SHARED_MAILBOX_MODE = mode;
  sent = [];
  signIn.mockClear();
  const result = await dispatch({
    method: 'tools/call',
    params: { name: tool, arguments: args },
    id: 1,
  });
  return {
    text: result.content[0].text,
    isError: result.isError === true,
    sent: [...sent],
    signedIn: signIn.mock.calls.length > 0,
  };
}

const writesTo = (root, requests) =>
  requests.filter(
    (r) => /^(POST|PATCH|PUT|DELETE) /.test(r) && r.includes(` ${root}/`)
  );

const REFUSAL =
  /^Changing a shared mailbox is turned off: with OUTLOOK_SHARED_MAILBOX=read this server only reads shared mailboxes\. Nothing was changed\./m;
const SEND_REFUSAL = /Sending and drafting as a shared mailbox is turned off/;

/** Refused before sign-in and before any request. */
function expectRefused(outcome, text = REFUSAL) {
  expect(outcome).toMatchObject({ isError: true, signedIn: false, sent: [] });
  expect(outcome.text.replace(/^Error [a-z]+ [a-z]+: /, '')).toMatch(text);
}

describe('the sweep covers every tool that takes a mailbox', () => {
  test('a mailbox is always called sharedMailbox', () => {
    const others = TOOLS.flatMap((tool) =>
      Object.entries(tool.inputSchema.properties)
        .filter(
          ([name, { description = '' }]) =>
            name !== 'sharedMailbox' &&
            !/^Alias for `sharedMailbox`/.test(description) &&
            (/mailbox/i.test(name) ||
              /address of (a|the) shared/i.test(description))
        )
        .map(([name]) => `${tool.name} ${name}`)
    );
    expect(others).toEqual([]);
  });

  test('every tool and action has arguments to run', () => {
    expect(CASES.filter((c) => !ARGS[c.key]?.length)).toEqual([]);
    expect(WRITES.length).toBeGreaterThan(30);
    expect(READS.length).toBeGreaterThan(15);
  });
});

describe('read mode', () => {
  test.each(WRITES)('refuses $label', async (c) => {
    for (const args of callsOf(c)) {
      expectRefused(
        await run('read', c.tool, args),
        SENDERS.has(c.tool) ? SEND_REFUSAL : REFUSAL
      );
    }
  });

  test.each(READS)('$label works as with changes allowed', async (c) => {
    for (const args of callsOf(c)) {
      const read = await run('read', c.tool, args);
      expect(writesTo('users', read.sent)).toEqual([]);
      expect(read).toMatchObject({ isError: false });
      expect(read.sent).toContainEqual(
        expect.stringMatching(`^GET users/${SHARED}/`)
      );
      const changesAllowed = await run('readwrite', c.tool, args);
      expect([...read.sent].sort()).toEqual([...changesAllowed.sent].sort());
    }
  });

  // Null counts as left out; blank and `me` mean the signed-in account.
  test.each(WRITES.filter((c) => !SENDERS.has(c.tool)))(
    '$label still changes your own mailbox',
    async (c) => {
      for (const own of [null, 'me', '']) {
        for (const args of callsOf(c, own).filter((a) => !a.dryRun)) {
          const outcome = await run('read', c.tool, args);
          expect(outcome.isError).toBe(false);
          expect(writesTo('me', outcome.sent).length).toBeGreaterThan(0);
          expect(outcome.sent.join('\n')).not.toMatch(/ users\//);
        }
      }
    }
  );
});

// Proves that the refusals above stop calls that really would write.
describe('with changes allowed', () => {
  test.each(WRITES)('$label changes the shared mailbox', async (c) => {
    const modes = SENDERS.has(c.tool) ? ['send'] : ['readwrite', 'send'];
    for (const mode of modes) {
      for (const args of callsOf(c)) {
        const outcome = await run(mode, c.tool, args);
        const writes = writesTo(`users/${SHARED}`, outcome.sent).filter(
          (w) => !w.endsWith('/getMailTips')
        );
        expect({ text: outcome.text, isError: outcome.isError }).toEqual({
          text: expect.any(String),
          isError: false,
        });
        expect(writes.length > 0).toBe(args.dryRun !== true);
        expect(writesTo('me', outcome.sent)).toEqual([]);
      }
    }
  });
});

describe('beside the other refusals, still before sign-in', () => {
  const shared = { sharedMailbox: SHARED };

  test('says how the user can allow changes', async () => {
    const { text } = await run('read', 'update-email', {
      action: 'mark-read',
      id: 'm',
      ...shared,
    });
    expect(text).toMatch(/OUTLOOK_SHARED_MAILBOX=true/);
    expect(text).toMatch(/OUTLOOK_SHARED_MAILBOX=send/);
    expect(text).toMatch(/restart the server/);
    expect(text).toMatch(/auth action=authenticate force=true/);
  });

  test('with shared mailboxes off, the advice on turning them on', async () => {
    for (const c of WRITES) {
      for (const args of callsOf(c)) {
        expectRefused(
          await run('off', c.tool, args),
          /Shared-mailbox support is turned off/
        );
      }
    }
  });

  test('read-only mode answers first', async () => {
    config.READ_ONLY = true;
    const args = { action: 'delete', folderId: 'f', dryRun: true, ...shared };
    expectRefused(await run('read', 'folders', args), /read-only mode/);
  });

  test('a dry run that an action does not have is refused as such', async () => {
    const args = { action: 'create', name: 'New', dryRun: true, ...shared };
    expectRefused(
      await run('read', 'folders', args),
      /dryRun is not supported for folders action=create/
    );
  });

  test('ids that disagree are refused as such', async () => {
    const args = { action: 'flag', id: 'm', ids: ['m2'], ...shared };
    expectRefused(await run('read', 'update-email', args), /isn't in `ids`/);
  });

  test.each([
    [{ action: 'delete', folderName: 'Inbox' }],
    [{ action: 'delete', folderName: 'sent' }],
    [{ action: 'delete', folderName: 'No such folder' }],
    [{ action: 'create', name: 'New', parentFolder: 'sent' }],
    [{ action: 'move', emailIds: 'm', targetFolder: 'sent' }],
    [{ action: 'move', emailIds: 'm', targetFolder: 'No such folder' }],
  ])('a folder name is not looked up: %j', async (args) => {
    expectRefused(await run('read', 'folders', { ...args, ...shared }));
  });

  test('an address that is not one is refused as such', async () => {
    const args = { action: 'create', name: 'New', sharedMailbox: 'team' };
    expectRefused(await run('read', 'folders', args), /Invalid mailbox "team"/);
  });
});

/**
 * `email` is an alias of `sharedMailbox`, so a call may carry both: one of
 * them blank or null is left out, whichever it is.
 */
describe('both names for the mailbox at once', () => {
  const BOTH = CASES.filter(
    (c) =>
      c.mailboxName === 'sharedMailbox' &&
      CASES.some((o) => o.key === c.key && o.mailboxName === 'email')
  );
  const PAIRS = [
    [' ', SHARED],
    ['', SHARED],
    ['\t\n', ` ${SHARED} `],
    [null, SHARED],
    [SHARED, ' '],
    [SHARED, null],
    [SHARED, SHARED.toUpperCase()],
  ];

  test('there are tools to check', () => {
    expect(new Set(BOTH.map((c) => c.tool)).size).toBeGreaterThan(6);
  });

  test.each(BOTH)('$key uses the one that names a mailbox', async (c) => {
    for (const args of callsOf(c)) {
      const alone = await run('readwrite', c.tool, args);
      expect(alone.isError).toBe(false);
      for (const [sharedMailbox, email] of PAIRS) {
        const both = await run('readwrite', c.tool, {
          ...args,
          sharedMailbox,
          email,
        });
        expect({ sharedMailbox, email, ...both, text: '' }).toEqual({
          sharedMailbox,
          email,
          ...alone,
          sent: expect.arrayContaining(alone.sent),
          text: '',
        });
        expect(both.sent.join('\n')).not.toMatch(/ me\//);
        if (!c.reads) {
          expectRefused(
            await run('read', c.tool, { ...args, sharedMailbox, email })
          );
        }
      }
    }
  });

  test.each(BOTH)('$key refuses two different mailboxes', async (c) => {
    for (const args of callsOf(c)) {
      for (const [sharedMailbox, email] of [
        [SHARED, 'other@example.com'],
        ['me', SHARED],
        [SHARED, 'me'],
      ]) {
        for (const mode of ['off', 'read', 'readwrite', 'send']) {
          expectRefused(
            await run(mode, c.tool, { ...args, sharedMailbox, email }),
            /^`sharedMailbox` and `email` name different mailboxes\. Nothing was sent or changed\./
          );
        }
      }
    }
  });

  test.each(BOTH.filter((c) => c.tool !== 'access-shared-mailbox'))(
    '$key means your own mailbox when both are blank',
    async (c) => {
      for (const args of callsOf(c)) {
        const own = { ...args, sharedMailbox: ' ', email: '' };
        const outcome = await run('off', c.tool, own);
        expect(outcome.isError).toBe(false);
        expect(outcome.sent.join('\n')).toMatch(/ me\//);
        expect(outcome.sent.join('\n')).not.toMatch(/ users\//);
      }
    }
  );
});
