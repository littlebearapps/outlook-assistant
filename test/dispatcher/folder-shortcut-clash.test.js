/**
 * A folder shortcut (`sent`, `junk`, `spam`, …) that is also the name of one
 * of the mailbox's own top-level folders (#539). A change refuses it and lists
 * both folders; a read keeps the shortcut and says which folder it used; the
 * folder list marks the paths that lead somewhere else.
 */
const fs = require('fs');
const os = require('os');
const { startGraphStub, answerEach } = require('../helpers/graph-stub');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

enableSharedMailbox();
const handler = createRequestHandler(TOOLS);
const TEAM = 'team@example.com';

/** An ID as long as Graph's, which `manage-rules` tells from a name. */
const id = (name) => `ID-${Buffer.from(name).toString('hex')}`.padEnd(100, '0');

const ENGLISH = {
  inbox: 'Inbox',
  drafts: 'Drafts',
  sentitems: 'Sent Items',
  deleteditems: 'Deleted Items',
  junkemail: 'Junk Email',
  archive: 'Archive',
  outbox: 'Outbox',
};
const GERMAN = {
  inbox: 'Posteingang',
  drafts: 'Entwürfe',
  sentitems: 'Gesendete Elemente',
  deleteditems: 'Gelöschte Elemente',
  junkemail: 'Junk-E-Mail',
  archive: 'Archiv',
  outbox: 'Postausgang',
};

let graph;
/** Messages a listing returns, and whether a delta sync has none. */
let inFolder = [];
let nothingToSync = false;
/** Folder paths as `Parent > Child`, so that a name can hold a slash. */
let folders;

/**
 * A mailbox with the system folders called `names`, plus `own` folders, each
 * a list of names from the top. `pageSize` sets the length of a listing page.
 */
function mailbox(names, own = [], { pageSize = 100 } = {}) {
  folders = [...Object.values(names).map((name) => [name]), ...own].map(
    (names_) => ({ names: names_, id: id(names_.join(' > ')) })
  );
  const under = (parent) =>
    folders.filter(
      (f) =>
        f.names.length === parent.length + 1 &&
        parent.every((name, i) => f.names[i] === name)
    );
  const shape = (f) => ({
    id: f.id,
    displayName: f.names.at(-1),
    parentFolderId: 'root',
    childFolderCount: under(f.names).length,
    totalItemCount: 0,
    unreadItemCount: 0,
  });
  const page = (list, req) => {
    const skip = Number(req.query?.get('$skip')) || 0;
    const next = skip + pageSize < list.length;
    return {
      value: list.slice(skip, skip + pageSize).map(shape),
      ...(next && {
        '@odata.nextLink': `https://graph.microsoft.com/v1.0/${req.path}?$skip=${skip + pageSize}`,
      }),
    };
  };
  const notFound = {
    status: 404,
    body: { error: { code: 'ErrorItemNotFound', message: 'x' } },
  };
  const one = (req) => {
    const path = req.path.replace(/^(me|users\/[^/]+)\//, '');
    if (req.method === 'POST' || req.method === 'PATCH') {
      return { status: 201, body: { ...req.body, id: 'made' } };
    }
    if (req.method === 'DELETE') return { status: 204, body: {} };
    if (path === 'mailFolders') {
      return { status: 200, body: page(under([]), req) };
    }
    const [, key, rest = ''] = /^mailFolders\/([^/]+)\/?(.*)$/.exec(path) || [];
    const name = names[key?.toLowerCase()];
    const folder = folders.find((f) =>
      name ? f.names.length === 1 && f.names[0] === name : f.id === key
    );
    if (path.endsWith('/messages/delta')) {
      return {
        status: 200,
        body: {
          value: nothingToSync ? [] : [{ id: 'm1', subject: 'S' }],
          '@odata.deltaLink': `https://graph.microsoft.com/v1.0/${req.path}?$deltatoken=t`,
        },
      };
    }
    if (/messages|messageRules/.test(path)) {
      const [, single] = /\/?messages\/(m\d)$/.exec(path) || [];
      return { status: 200, body: single ? inFolder[0] : { value: inFolder } };
    }
    if (!folder) return notFound;
    if (rest === 'childFolders') {
      return { status: 200, body: page(under(folder.names), req) };
    }
    return { status: 200, body: shape(folder) };
  };
  graph.answer = answerEach(one);
}

async function call(name, args) {
  graph.requests.length = 0;
  const result = await handler({
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const requests = [...graph.requests];
  return {
    isError: result.isError === true,
    text: result.content[0].text,
    reads: requests.filter((r) => r.method === 'GET').length,
    writes: requests.filter((r) => r.method !== 'GET'),
    paths: requests.map((r) => r.path),
  };
}

beforeAll(async () => {
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  graph = await startGraphStub(() => {});
});
afterAll(async () => {
  await graph.stop();
  jest.restoreAllMocks();
});

const RULE = { action: 'create', name: 'R', containsSubject: 'x' };
/** [label, tool, the call for a folder, the parameter the next step names] */
const CHANGES = [
  [
    'folders create',
    'folders',
    (f) => ({ action: 'create', name: 'New', parentFolder: f }),
    'parentFolderId',
  ],
  [
    'folders move',
    'folders',
    (f) => ({ action: 'move', emailIds: 'm1', targetFolder: f }),
    'targetFolderId',
  ],
  [
    'folders delete',
    'folders',
    (f) => ({ action: 'delete', folderName: f }),
    'folderId',
  ],
  [
    'folders delete, dry run',
    'folders',
    (f) => ({ action: 'delete', folderName: f, dryRun: true }),
    'folderId',
  ],
  ...['moveToFolder', 'copyToFolder'].flatMap((param) => [
    [`rule ${param}`, 'manage-rules', (f) => ({ ...RULE, [param]: f }), param],
    [
      `rule ${param}, dry run`,
      'manage-rules',
      (f) => ({ ...RULE, [param]: f, dryRun: true }),
      param,
    ],
  ]),
];
/** `folders` delete refuses a bare shortcut before any request. */
const BARE = CHANGES.filter(([label]) => !label.startsWith('folders delete'));

function expectRefusal(result, param, ids) {
  expect(result.isError).toBe(true);
  expect(result.writes).toEqual([]);
  for (const each of ids) expect(result.text).toContain(each);
  expect(result.text).toMatch(/ambiguous/);
  expect(result.text).toMatch(
    new RegExp(`Next step: [^\\n]*\\bID\\b[^\\n]*\`${param}\``)
  );
  // A path can't tell the two apart, so the step must not offer one.
  expect(result.text).toMatch(/Next step: [^\n]*not its path/);
}

describe.each(CHANGES)('%s', (_label, tool, args, param) => {
  test.each(['Sent/Invoices', '/sent/invoices/', ' SENT / Invoices '])(
    'refuses the path %j when both folders have it',
    async (path) => {
      mailbox(ENGLISH, [
        ['Sent'],
        ['Sent', 'Invoices'],
        ['Sent Items', 'Invoices'],
      ]);
      expectRefusal(await call(tool, args(path)), param, [
        id('Sent > Invoices'),
        id('Sent Items > Invoices'),
      ]);
    }
  );

  test.each([
    ['the system folder', ['Sent Items', 'Invoices']],
    ['your own folder', ['Sent', 'Invoices']],
  ])('refuses it when only %s has it, naming no parent ID', async (_w, has) => {
    mailbox(ENGLISH, [['Sent'], has]);
    const result = await call(tool, args('Sent/Invoices'));
    expectRefusal(result, param, [id(has.join(' > '))]);
    // The parent's ID in a delete would remove the parent.
    expect(result.text).not.toContain(id('Sent'));
    expect(result.text).not.toContain(id('Sent Items'));
  });

  test('finds the other folder on a later page', async () => {
    const others = Array.from({ length: 5 }, (_, i) => [`F${i}`]);
    mailbox(
      ENGLISH,
      [...others, ['Spam'], ['Spam', 'Old'], ['Junk Email', 'Old']],
      {
        pageSize: 3,
      }
    );
    expectRefusal(await call(tool, args('spam/old')), param, [
      id('Spam > Old'),
      id('Junk Email > Old'),
    ]);
  });

  test('refuses an English name in a German mailbox that has both', async () => {
    mailbox(GERMAN, [['Inbox'], ['Inbox', 'A'], ['Posteingang', 'A']]);
    expectRefusal(await call(tool, args('Inbox/A')), param, [
      id('Inbox > A'),
      id('Posteingang > A'),
    ]);
  });

  test('refuses a name with a slash that reads as the same path', async () => {
    mailbox(ENGLISH, [['Clients'], ['Clients', 'Acme'], ['Clients/Acme']]);
    expectRefusal(await call(tool, args('Clients/Acme')), param, [
      id('Clients > Acme'),
      id('Clients/Acme'),
    ]);
  });

  test('refuses names that differ only in spaces at their ends', async () => {
    mailbox(ENGLISH, [['P'], ['P', 'Acme'], ['P', ' Acme'], ['P', 'Acme/']]);
    expectRefusal(await call(tool, args('P/Acme')), param, [
      id('P > Acme'),
      id('P >  Acme'),
      id('P > Acme/'),
    ]);
  });

  test('refuses a system folder name with a space that has a twin', async () => {
    mailbox(ENGLISH, [['Inbox', 'A'], ['Inbox '], ['Inbox ', 'A']]);
    expectRefusal(await call(tool, args('Inbox /A')), param, [
      id('Inbox > A'),
      id('Inbox  > A'),
    ]);
  });

  test.each([
    ['/Inbox/A', ['/Inbox', 'A']],
    ['Inbox/A/', ['Inbox/A/']],
  ])('refuses %j when a folder has that slash in its name', async (...row) => {
    const [path, twin] = row;
    mailbox(ENGLISH, [['Inbox', 'A'], twin.slice(0, 1), twin]);
    expectRefusal(await call(tool, args(path)), param, [
      id('Inbox > A'),
      id(twin.join(' > ')),
    ]);
  });

  test.each([' Inbox / A ', '/Inbox/A', 'Inbox/A/'])(
    'takes %j when there is no twin',
    async (path) => {
      mailbox(ENGLISH, [['Inbox', 'A']]);
      expect((await call(tool, args(path))).isError).toBe(false);
    }
  );

  test.each(['P//', '//P', 'P/ ', 'P/ /', ' /P', '/'])(
    'refuses %j, which could be a folder with no name to give',
    async (path) => {
      mailbox(ENGLISH, [['P'], ['P', '/'], ['P', ' ']]);
      const result = await call(tool, args(path));
      expect(result.isError).toBe(true);
      expect(result.paths).toEqual([]);
      expect(result.text).toMatch(
        new RegExp(
          `Next step: [^\\n]*without the extra slash or space[^\\n]*, or,? [^\\n]*\\bID in \`${param}\``
        )
      );
    }
  );

  describe('when the top-level folders cannot be read', () => {
    /** @param {number} status - Graph's answer to that listing */
    const closed = (status, code) => {
      const plain = graph.answer;
      graph.answer = (req, res) => {
        if (!/^(me|users\/[^/]+)\/mailFolders$/.test(req.path)) {
          return plain(req, res);
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code, message: 'secret' } }));
      };
    };

    test.each([
      [403, 'ErrorAccessDenied'],
      [404, 'ErrorItemNotFound'],
    ])('refuses a shortcut, and gives the ID (%i)', async (status, code) => {
      mailbox(ENGLISH, [['Sent Items', 'Invoices']]);
      closed(status, code);
      const result = await call(tool, args('Sent/Invoices'));
      expect(result.isError).toBe(true);
      expect(result.writes).toEqual([]);
      expect(result.text).toContain(`${status} ${code}`);
      expect(result.text).toMatch(/whether "Sent" is also the name of another/);
      expect(result.text).toContain(id('Sent Items > Invoices'));
      // The parent's ID in a delete would remove the parent.
      expect(result.text).not.toContain(id('Sent Items'));
      expect(result.text).toMatch(
        new RegExp(`Next step: [^\\n]*\\bID\\b[^\\n]*\`${param}\``)
      );
      expect(result.text).not.toMatch(/Access denied|another tool|secret/);
    });

    test("says so when Outlook's own folder does not have it", async () => {
      mailbox(ENGLISH, []);
      closed(403, 'ErrorAccessDenied');
      const { isError, text, writes } = await call(tool, args('Sent/Invoices'));
      expect(isError).toBe(true);
      expect(writes).toEqual([]);
      expect(text).toMatch(/"Sent Items" folder has no "Invoices"/);
      expect(text).not.toContain(id('Sent Items'));
    });

    test('a passing failure is still reported as one', async () => {
      mailbox(ENGLISH, [['Sent Items', 'Invoices']]);
      closed(500, 'InternalServerError');
      const { isError, text } = await call(tool, args('Sent/Invoices'));
      expect(isError).toBe(true);
      expect(text).toMatch(/500 InternalServerError/);
      expect(text).toMatch(/often temporary/);
    });

    test("the system folder's own name still works", async () => {
      mailbox(ENGLISH, [['Sent Items', 'Invoices']]);
      closed(403, 'ErrorAccessDenied');
      const result = await call(tool, args('Sent Items/Invoices'));
      expect(result.isError).toBe(false);
    });
  });

  test('takes one slash at each end', async () => {
    mailbox(ENGLISH, [['P']]);
    expect((await call(tool, args('/P/'))).isError).toBe(false);
  });

  test.each([
    ['at the top', [['Acme'], ['Acme ']]],
    [
      'found by its name alone',
      [
        ['P', 'Acme'],
        ['P', 'Acme '],
      ],
    ],
  ])('refuses a bare name with such a twin %s', async (_w, own) => {
    mailbox(ENGLISH, [['P'], ...own]);
    const ids = own.map((names) => id(names.join(' > ')));
    expectRefusal(await call(tool, args('Acme')), param, ids);
  });

  test('takes the ID the refusal gave', async () => {
    mailbox(ENGLISH, [
      ['Sent'],
      ['Sent', 'Invoices'],
      ['Sent Items', 'Invoices'],
    ]);
    const named = args('Sent/Invoices');
    const key = Object.keys(named).find((k) => named[k] === 'Sent/Invoices');
    const { [key]: _path, ...rest } = named;
    const result = await call(tool, {
      ...rest,
      [param]: id('Sent > Invoices'),
    });
    expect(result.isError).toBe(false);
    if (!named.dryRun) {
      const sent = result.writes
        .map((w) => decodeURIComponent(w.path) + w.body)
        .join();
      expect(sent).toContain(id('Sent > Invoices'));
    }
  });

  test.each([
    ['English', ENGLISH, 'Sent/Invoices', 'Sent Items'],
    ['German', GERMAN, 'sent/Invoices', 'Gesendete Elemente'],
    ['German', GERMAN, 'Inbox/Invoices', 'Posteingang'],
  ])('works as before without a clash: %s', async (_l, names, path, top) => {
    // A nested folder with the shortcut's name is no clash.
    mailbox(names, [[top, 'Invoices'], ['Projects'], ['Projects', 'Sent']]);
    const result = await call(tool, args(path));
    expect(result.isError).toBe(false);
    if (result.writes.length > 0) {
      const sent = result.writes.map((w) => w.path + w.body).join();
      expect(sent).toContain(id(`${top} > Invoices`));
    }
  });
});

describe.each(BARE)('%s, a name on its own', (_label, tool, args, param) => {
  test.each([
    ['sent', 'Sent', 'Sent Items'],
    ['/Sent/', 'Sent', 'Sent Items'],
    ['SentItems', 'SentItems', 'Sent Items'],
    ['Deleted', 'Deleted', 'Deleted Items'],
    ['junk', 'Junk', 'Junk Email'],
    ['Spam', 'Spam', 'Junk Email'],
  ])('refuses %j next to a folder %j', async (given, own, other) => {
    mailbox(ENGLISH, [[own]]);
    expectRefusal(await call(tool, args(given)), param, [id(own), id(other)]);
  });

  test('refuses it in a German mailbox, for a system folder name too', async () => {
    mailbox(GERMAN, [['Archive']]);
    expectRefusal(await call(tool, args('archive')), param, [
      id('Archive'),
      id('Archiv'),
    ]);
  });

  test.each([
    ['English', ENGLISH],
    ['German', GERMAN],
  ])('every shortcut works without a clash: %s', async (_l, names) => {
    const { WELL_KNOWN } = require('../../folder/resolve');
    for (const [alias, key] of Object.entries(WELL_KNOWN)) {
      mailbox(names, [
        ['Projects'],
        ['Projects', 'Sent'],
        ['Projects', 'Spam'],
      ]);
      const result = await call(tool, args(alias));
      expect([alias, result.isError]).toEqual([alias, false]);
      const sent = result.writes.map((w) => w.path + w.body).join();
      if (result.writes.length) expect(sent).toContain(id(names[key]));
    }
  });
});

test('a rule update refuses it too', async () => {
  mailbox(ENGLISH, [['Spam']]);
  const plain = graph.answer;
  const rule = { id: 'r1', displayName: 'R', sequence: 1, isEnabled: false };
  graph.answer = (req, res) => {
    if (req.method === 'GET' && req.path.endsWith('messageRules')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ value: [rule] }));
    }
    return plain(req, res);
  };
  for (const dryRun of [false, true]) {
    const result = await call('manage-rules', {
      action: 'update',
      ruleId: 'r1',
      moveToFolder: 'Spam',
      dryRun,
    });
    expectRefusal(result, 'moveToFolder', [id('Spam'), id('Junk Email')]);
  }
});

test('a rule with two folders in doubt gets a step for each kind', async () => {
  mailbox(ENGLISH, [['Spam']]);
  const { text } = await call('manage-rules', {
    ...RULE,
    moveToFolder: 'spam',
    copyToFolder: 'Missing',
  });
  const step = text.split('Next step: ')[1];
  expect(step).toMatch(/path .* or ID in `copyToFolder`/);
  expect(step).toMatch(/its ID in `moveToFolder`, not its path/);
});

test('a rule with an extra slash and a missing folder gets a step for each', async () => {
  mailbox(ENGLISH, [['P']]);
  const { text } = await call('manage-rules', {
    ...RULE,
    moveToFolder: 'P//',
    copyToFolder: 'Missing',
  });
  const step = text.split('Next step: ')[1];
  expect(step).toMatch(/path .* or ID in `copyToFolder`/);
  expect(step).toMatch(/extra slash or space.*ID in `moveToFolder`/);
});

test('a rule says which folder it uses', async () => {
  mailbox(ENGLISH, []);
  for (const dryRun of [false, true]) {
    const { text } = await call('manage-rules', {
      ...RULE,
      moveToFolder: 'spam',
      dryRun,
    });
    expect(text).toContain('Junk Email');
  }
});

test('the protected folders are refused without a request, clash or not', async () => {
  mailbox(ENGLISH, [['Sent'], ['Spam']]);
  for (const folderName of ['Sent', '/spam/', 'inbox']) {
    const result = await call('folders', { action: 'delete', folderName });
    expect(result.text).toMatch(/Cannot delete protected folder/);
    expect(result.paths).toEqual([]);
  }
});

test('a shared mailbox is checked in its own folders', async () => {
  mailbox(ENGLISH, [['Spam']]);
  const result = await call('folders', {
    action: 'move',
    emailIds: 'm1',
    targetFolder: 'spam',
    sharedMailbox: TEAM,
  });
  expectRefusal(result, 'targetFolderId', [id('Spam'), id('Junk Email')]);
  for (const path of result.paths) expect(path).toMatch(`users/${TEAM}/`);
});

test('a bare system folder name with a space or slash that has a twin', async () => {
  for (const [given, twin] of [
    [' Inbox', ' Inbox'],
    ['/Inbox /', ' Inbox'],
    ['/Inbox', '/Inbox'],
    ['Inbox/', 'Inbox/'],
  ]) {
    mailbox(ENGLISH, [[twin]]);
    const result = await call('folders', {
      action: 'move',
      emailIds: 'm1',
      targetFolder: given,
    });
    expectRefusal(result, 'targetFolderId', [id('Inbox'), id(twin)]);
  }
});

describe('requests', () => {
  const move = (targetFolder) =>
    call('folders', { action: 'move', emailIds: 'm1', targetFolder });

  test.each([
    // [the text, mailbox, GETs]
    ['Inbox', ENGLISH, 1],
    ['archive', ENGLISH, 1],
    ['Sent Items', ENGLISH, 1],
    ['Inbox/A', ENGLISH, 2],
    // A slash was dropped from the end, so they are read here too.
    ['/Inbox/A', ENGLISH, 3],
    ['/Inbox', ENGLISH, 2],
    // Its name differs from the text, so the top-level folders are read.
    ['sent', ENGLISH, 2],
    ['inbox', GERMAN, 2],
    ['sent/A', ENGLISH, 3],
    // Not a shortcut: as before.
    ['Posteingang', GERMAN, 1],
    ['Posteingang/A', GERMAN, 2],
    // An unrelated name with a slash costs nothing.
    ['B/C', { ...ENGLISH, other: 'X/Y' }, 2],
  ])('moving to %j takes the same or one more', async (text, names, reads) => {
    mailbox(names, [
      [names.inbox, 'A'],
      [names.sentitems, 'A'],
      ['B'],
      ['B', 'C'],
    ]);
    const result = await move(text);
    expect(result.isError).toBe(false);
    expect(result.reads).toBe(reads);
  });
});

describe('reads keep the shortcut and name the folder', () => {
  beforeEach(() =>
    mailbox(ENGLISH, [['Spam'], ['Spam', 'Old'], ['Junk Email', 'Old']])
  );
  const READS = [
    ['list', 'search-emails', {}],
    ['search', 'search-emails', { subject: 'x' }],
    ['conversations', 'search-emails', { groupByConversation: true }],
    ['delta', 'search-emails', { deltaMode: true }],
    ['stats', 'folders', { action: 'stats' }],
    ['shared mailbox', 'access-shared-mailbox', { sharedMailbox: TEAM }],
  ];
  test.each(READS)('%s', async (_label, tool, args) => {
    const bare = await call(tool, { ...args, folder: 'spam' });
    expect(bare.isError).toBe(false);
    expect(bare.text).toContain('Junk Email');
    const nested = await call(tool, { ...args, folder: 'spam/old' });
    expect(nested.isError).toBe(false);
    expect(nested.text).toMatch(/Junk Email( \(system folder\))?\/Old/i);
    expect(nested.paths.join()).toContain(id('Junk Email > Old'));
  });

  test.each(['minimal', 'standard', 'full'])(
    'delta sync and stats at %s, with nothing in the folder',
    async (outputVerbosity) => {
      nothingToSync = true;
      const args = { folder: 'spam/old', outputVerbosity };
      const sync = await call('search-emails', { ...args, deltaMode: true });
      nothingToSync = false;
      expect(sync.text).toContain('Junk Email/Old');
      const stats = await call('folders', { ...args, action: 'stats' });
      expect(stats.text).toContain('Junk Email/Old');
    }
  );

  test.each([
    ['spam', 'Junk Email (system folder)'],
    ['Inbox', 'Inbox (system folder)'],
    ['spam/old', 'Junk Email (system folder)/old'],
  ])('export from %j', async (folder, shown) => {
    const args = {
      target: 'messages',
      outputDir: fs.mkdtempSync(`${os.tmpdir()}/clash-`),
      searchQuery: { folder, subject: 'x' },
    };
    expect((await call('export', args)).text).toContain(`in ${shown};`);
    inFolder = [{ id: 'm1', subject: 'S', receivedDateTime: '2026-01-01' }];
    for (const format of ['csv', 'json']) {
      const { text } = await call('export', { ...args, format });
      expect(text).toContain(`| Folder searched | ${shown} |`);
    }
    inFolder = [];
    fs.rmSync(args.outputDir, { recursive: true });
  });

  // Your own `Inbox` in a German mailbox, and Outlook's `Posteingang`.
  test.each(READS)('a system name in another language: %s', async (...row) => {
    const [, tool, args] = row;
    mailbox(GERMAN, [['Inbox']]);
    const { text } = await call(tool, { ...args, folder: 'Inbox' });
    expect(text).toMatch(/Inbox \(system folder\)|Posteingang/);
  });

  test('no folder given: nothing to explain', async () => {
    const { text } = await call('search-emails', {});
    expect(text).toBe('No emails found in inbox.');
  });

  test('a path only your own folder has says to use the ID', async () => {
    mailbox(ENGLISH, [['Spam'], ['Spam', 'Mine']]);
    const { text, isError } = await call('search-emails', {
      folder: 'Spam/Mine',
    });
    expect(isError).toBe(true);
    expect(text).toMatch(/"Spam" .*Junk Email.*\bID\b/s);
  });
});

describe('the folder list', () => {
  const list = (args = {}) => call('folders', { action: 'list', ...args });
  const line = (text, folder) =>
    text.split('\n').find((l) => l.includes(`[id: ${id(folder)}]`));
  const MARK = /use the ID/i;

  test('marks the paths that lead to another folder', async () => {
    mailbox(ENGLISH, [
      ['Sent'],
      ['Sent', 'Invoices'],
      ['Sent Items', 'Invoices'],
      ['Clients/Acme'],
      ['Projects'],
      ['Projects', 'Sent'],
    ]);
    for (const args of [{}, { includeChildren: true }]) {
      const { text } = await list(args);
      for (const folder of ['Sent', 'Sent > Invoices', 'Clients/Acme']) {
        expect(line(text, folder)).toMatch(MARK);
      }
      for (const folder of [
        'Sent Items',
        'Sent Items > Invoices',
        'Projects',
      ]) {
        expect(line(text, folder)).not.toMatch(MARK);
      }
      expect(text).toMatch(/`Sent`.*Sent Items/);
    }
    expect(line((await list()).text, 'Projects > Sent')).not.toMatch(MARK);
  });

  test('an ordinary mailbox gets no mark and no extra request', async () => {
    mailbox(ENGLISH, [['Projects']]);
    const { text, reads } = await list();
    expect(text).not.toMatch(MARK);
    expect(reads).toBe(1);
  });

  test('the older name of Junk Email costs no extra request', async () => {
    const older = { ...ENGLISH, junkemail: 'Junk E-mail' };
    mailbox(older, [['Projects']]);
    const { text, reads } = await list();
    expect(text).not.toMatch(MARK);
    expect(reads).toBe(1);
    // Beside it, a folder called "Junk Email" is your own.
    mailbox(older, [['Junk Email']]);
    const both = (await list()).text;
    expect(line(both, 'Junk Email')).toMatch(MARK);
    expect(line(both, 'Junk E-mail')).not.toMatch(MARK);
  });

  test('a localised mailbox: the real system folder is not marked', async () => {
    mailbox({ ...GERMAN, archive: 'Archive' }, [['Drafts']]);
    const { text } = await list();
    expect(line(text, 'Archive')).not.toMatch(MARK);
    expect(line(text, 'Drafts')).toMatch(MARK);
  });

  test('access-shared-mailbox marks them too', async () => {
    mailbox(ENGLISH, [['Spam']]);
    const { text } = await call('access-shared-mailbox', {
      sharedMailbox: TEAM,
      listFolders: true,
    });
    expect(text).toMatch(/`Spam`.*Junk Email/);
    expect(text.split('\n').find((l) => l.startsWith('- Spam'))).toMatch(
      new RegExp(`${id('Spam')}.*use the ID`)
    );
    expect(text).not.toContain(id('Inbox'));
  });

  test('every path without a mark leads back to its folder', async () => {
    mailbox(GERMAN, [
      ['Sent'],
      ['Sent', 'A'],
      ['Inbox'],
      ['Posteingang', 'A'],
      ['B/C'],
      ['B'],
      ['B', 'C'],
      ['D'],
      ['D '],
      ['D', 'E'],
    ]);
    const { text } = await list();
    const lines = text.split('\n').filter((l) => l.includes('[id: '));
    expect(lines).toHaveLength(folders.length);
    for (const each of lines) {
      const [, path, folderId] = /^(.*?) \[id: (\S+)\]/.exec(each);
      const result = await call('folders', {
        action: 'move',
        emailIds: 'm1',
        targetFolder: path,
      });
      const went = result.writes.map((w) => w.body).join();
      if (MARK.test(each)) expect(went).not.toContain(folderId);
      else expect(went).toContain(folderId);
    }
  });
});
