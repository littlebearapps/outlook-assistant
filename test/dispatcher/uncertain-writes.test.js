/** A failed request can still have changed the mailbox (#570). */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
  callGraphAPIBatch: jest.fn(),
}));

const { callGraphAPI, callGraphAPIBatch } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { wellKnownFolder } = require('../helpers/well-known-folders');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox('send');
const dispatch = createRequestHandler(TOOLS);
const team = 'team@example.com';
const mail = { to: team, subject: 'Plans', body: 'Hello' };
const rule = {
  action: 'create',
  name: 'Plans',
  sentToMe: true,
  markAsRead: true,
};
const contact = { action: 'create', displayName: 'Jo' };
const event = {
  subject: 'Plans',
  start: '2027-01-01T10:00:00',
  end: '2027-01-01T11:00:00',
};
const draft = { action: 'update', id: 'd', body: 'Changed' };
const override = { action: 'set', emailAddress: team };
const checkRule = /manage-rules.*action=list.*includeDetails: true/;
const failure = (status, graphCode, afterServerError = false) =>
  Object.assign(new Error('private response'), {
    status,
    graphCode,
    afterServerError,
  });
let writeError;

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  writeError = failure(504);
  callGraphAPIBatch.mockReset();
  callGraphAPI.mockReset().mockImplementation((_, method, path) => {
    if (method !== 'GET') return Promise.reject(writeError);
    if (path.endsWith('messageRules')) {
      return Promise.resolve({
        value: [{ id: 'r', displayName: 'Old', sequence: 1 }],
      });
    }
    if (path.endsWith('overrides')) {
      return Promise.resolve({
        value: [{ id: 'o', senderEmailAddress: { address: team } }],
      });
    }
    return Promise.resolve(
      wellKnownFolder(method, path) || {
        id: 'd',
        type: 'singleInstance',
        displayName: 'Old',
        value: [],
        isDraft: true,
        ...(path.startsWith('users/') && {
          from: { emailAddress: { address: team } },
        }),
        '@odata.etag': 'W/"1"',
        conversationIndex: Buffer.alloc(22, 1).toString('base64'),
        body: { contentType: 'text', content: 'Old' },
      }
    );
  });
});
afterEach(() => jest.restoreAllMocks());

const call = (name, args) =>
  dispatch({ method: 'tools/call', params: { name, arguments: args } });

async function run(name, args) {
  const result = await call(name, args);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('private response');
  return result.content[0].text;
}

const createsAndEvents = [
  ['manage-rules', rule, checkRule],
  ['manage-contact', contact, /manage-contact.*action=search.*query/],
  ...['cancel', 'decline', 'delete', 'update'].map((action) => [
    'manage-event',
    { action, eventId: 'e', ...(action === 'update' && { subject: 'New' }) },
    /list-events/,
  ]),
];

describe.each(createsAndEvents)('%s %j', (tool, args, check) => {
  test.each([504, 408, 'ECONNRESET'])('%s after the write', async (status) => {
    writeError =
      typeof status === 'number'
        ? failure(status)
        : Object.assign(new Error('lost'), { code: status });
    const text = await run(tool, args);
    expect(text).toMatch(/Next step: .*may have been/i);
    expect(text).toMatch(check);
    expect(text).not.toContain('then retry');
  });

  test('a definite refusal', async () => {
    writeError = failure(400, 'BadRequest');
    const text = await run(tool, args);
    expect(text).toContain('400 BadRequest');
    expect(text).toContain('Next step:');
    expect(text).not.toMatch(
      /may have been (created|changed|cancelled|deleted|declined)/
    );
  });
});

test.each([
  ['manage-contact', contact, /manage-contact.*action=search/],
  [
    'manage-category',
    { action: 'create', displayName: 'New' },
    /manage-category.*action=list/,
  ],
  ['manage-focused-inbox', override, /manage-focused-inbox.*action=list/],
  ['folders', { action: 'create', name: 'New' }, /folders.*action=list/],
  ['create-event', event, /list-events/],
  ['draft', { action: 'create' }, /Drafts/],
  ['draft', { action: 'reply', id: 'm' }, /Drafts/],
  ['draft', { action: 'reply-all', id: 'm' }, /Drafts/],
  ['draft', { action: 'forward', id: 'm', to: team, cc: team }, /Drafts/],
])('%s %j: creation returned no ID', async (tool, args, check) => {
  callGraphAPI.mockResolvedValue({ value: [] });
  const text = await run(tool, args);
  expect(text).toMatch(/didn't return .* ID/);
  expect(text).not.toContain('undefined');
  expect(text).toMatch(/may have been created|may already exist/);
  expect(text).toMatch(check);
  expect(callGraphAPI.mock.calls.at(-1)[1]).toBe('POST');
  if (tool === 'create-event') {
    const transaction = callGraphAPI.mock.calls[0][3].transactionId;
    expect(transaction).toBeTruthy();
    callGraphAPI.mockResolvedValue({ id: 'e' });
    await call(tool, args);
    expect(callGraphAPI.mock.calls[1][3].transactionId).toBe(transaction);
  }
});

test('rule creation returned no ID', async () => {
  callGraphAPI.mockResolvedValue({});
  const text = await run('manage-rules', rule);
  expect(text).toMatch(/Next step: .*may have been created/);
  expect(text).toMatch(checkRule);
});

test.each([undefined, team])(
  'no sent copy requested (%s)',
  async (sharedMailbox) => {
    const text = await run('send-email', {
      ...mail,
      sharedMailbox,
      saveToSentItems: false,
    });
    expect(text).toMatch(/unknown|may have been sent/);
    expect(text).toMatch(/Sent Items.*user/);
    expect(text).not.toMatch(/check Sent Items|folder=sent|then retry/i);
  }
);

const draftActions = [
  { action: 'create', to: team },
  { action: 'send', id: 'd' },
  { action: 'reply', id: 'm' },
  { action: 'reply-all', id: 'm' },
  { action: 'forward', id: 'd', to: team },
  draft,
];
test.each(draftActions)('a bad address on draft %j', async (args) => {
  writeError = failure(400, 'ErrorInvalidRecipients');
  const text = await run('draft', args);
  expect(text).toMatch(/Check each recipient address/);
  expect(text).not.toContain('current ID');
  if (args.action === 'create') expect(text).not.toMatch(/\bIDs?\b/);
});

test.each([400, 404])(
  'only an action taking an ID asks for one (%i)',
  async (status) => {
    writeError = failure(status);
    expect(await run('draft', { action: 'create' })).not.toMatch(/\bIDs?\b/);
    for (const args of draftActions.filter((a) => a.id)) {
      expect(await run('draft', args)).toContain('current ID');
    }
  }
);

test.each([
  ['manage-rules', { action: 'update', ruleId: 'r', name: 'New' }, checkRule],
  ['manage-rules', { action: 'reorder', ruleId: 'r', sequence: 2 }, checkRule],
  ['manage-rules', { action: 'delete', ruleId: 'r' }, checkRule],
  [
    'manage-contact',
    { action: 'delete', id: 'c' },
    /manage-contact.*action=get/,
  ],
  [
    'manage-contact',
    { action: 'update', id: 'c', jobTitle: 'Cook' },
    /manage-contact.*action=get/,
  ],
  [
    'manage-category',
    { action: 'update', id: 'c', color: 'preset1' },
    /manage-category.*action=list/,
  ],
  [
    'manage-category',
    { action: 'delete', id: 'c' },
    /manage-category.*action=list/,
  ],
  ['manage-focused-inbox', override, /manage-focused-inbox.*action=list/],
  [
    'manage-focused-inbox',
    { ...override, action: 'delete' },
    /manage-focused-inbox.*action=list/,
  ],
  ['folders', { action: 'delete', folderId: 'd' }, /folders.*action=list/],
  ['manage-event', { action: 'delete', eventId: 'e' }, /list-events/],
  [
    'manage-event',
    { action: 'update', eventId: 'e', subject: 'New' },
    /list-events/,
  ],
  ['draft', { action: 'delete', id: 'd' }, /Drafts|folder=drafts/],
  ['update-email', { action: 'mark-read', id: 'd' }, /search-emails/],
  ['update-email', { action: 'mark-unread', id: 'd' }, /search-emails/],
  [
    'mailbox-settings',
    { action: 'set-working-hours', startTime: '09:00' },
    /action=get.*workingHours/,
  ],
])('%s %j: 404 after a server error', async (tool, args, check) => {
  writeError = failure(404, 'Gone', true);
  const text = await run(tool, args);
  expect(text).toContain('404 Gone');
  expect(text).toMatch(/first attempt/i);
  expect(text).toMatch(/may have been/);
  expect(text).toMatch(check);
  expect(text).not.toMatch(/then retry/);
});

test('an earlier PATCH may itself explain the 412', async () => {
  writeError = failure(412, 'Conflict', true);
  const text = await run('draft', draft);
  expect(text).toMatch(/may have been set.*read-email/i);
  expect(text).not.toMatch(/nothing was changed|refused/);
});

test('a shared draft update was refused on the retry only', async () => {
  writeError = failure(403, 'ErrorAccessDenied', true);
  expect(await run('draft', { ...draft, sharedMailbox: team })).toMatch(
    /may have been set.*sharedMailbox=team/
  );
});

test('a move with an uncertain result keeps its check and metadata', async () => {
  // Moves are POSTs, so the client never actually retries one on a 5xx.
  callGraphAPIBatch.mockResolvedValueOnce([
    { error: failure(404, 'Gone', true), unconfirmed: true },
  ]);
  const result = await call('folders', {
    action: 'move',
    emailIds: 'm',
    targetFolderId: 'd',
  });
  expect(result.content[0].text).toMatch(/may have been moved.*target folder/);
  expect(result._meta.failed[0].unconfirmed).toBe(true);
});

test.each([
  ...createsAndEvents,
  ['draft', { action: 'create' }],
  ['draft', { action: 'reply', id: 'm' }],
  ['draft', { action: 'forward', id: 'm', to: team }],
  ['send-email', mail],
  ['create-event', event],
])('%s %j: sign-in failed', async (tool, args) => {
  tokenStorage.getValidAccessToken.mockRejectedValue(new Error('lost'));
  expect(await run(tool, args)).toContain('wait a minute');
  expect(callGraphAPI).not.toHaveBeenCalled();
});

test.each([
  ['manage-event', { action: 'cancel', eventId: 'e' }],
  ['manage-rules', { action: 'update', ruleId: 'r', name: 'New' }],
  ['folders', { action: 'move', targetFolderId: 'd', emailIds: 'm' }],
  ['folders', { action: 'create', name: 'New' }],
  ['manage-focused-inbox', override],
  ['draft', draft],
  ['manage-category', { action: 'list' }],
])('%s %j: a retried GET made no change', async (tool, args) => {
  callGraphAPI.mockRejectedValue(failure(400, 'BadRequest', true));
  const text = await run(tool, args);
  expect(text).toContain('400 BadRequest');
  expect(text).not.toMatch(
    /first attempt|may have been (set|changed|created|made|moved all)/i
  );
});

test.each([
  [
    'manage-category',
    { action: 'create', displayName: 'New' },
    /manage-category.*action=list/,
  ],
  ['folders', { action: 'create', name: 'New' }, /folders.*action=list/],
])('%s %j: check for a new entry first', async (tool, args, check) => {
  const text = await run(tool, args);
  expect(text).toMatch(/may have been/);
  expect(text).toMatch(check);
});

test('a 5xx with a recipient code is still uncertain', async () => {
  writeError = failure(500, 'ErrorInvalidRecipients');
  expect(await run('send-email', mail)).toContain('check Sent Items');
});

// The Graph client marks a write whose retry failed after a 5xx (#431).
const uncertain = () => ({
  error: failure(404, 'Gone', true),
  unconfirmed: true,
});
test.each(['flag', 'unflag', 'complete', 'set', 'add', 'remove'])(
  '%s: a 503 then a 404 on one PATCH',
  async (action) => {
    const ids = ['m1', 'm2'];
    const flags = ['flag', 'unflag', 'complete'].includes(action);
    if (action === 'complete') {
      callGraphAPIBatch.mockResolvedValueOnce(
        ids.map(() => ({ value: { flag: { flagStatus: 'flagged' } } }))
      );
    }
    if (['add', 'remove'].includes(action)) {
      callGraphAPIBatch.mockResolvedValueOnce(
        ids.map(() => ({ value: { categories: [] } }))
      );
    }
    callGraphAPIBatch.mockResolvedValueOnce([uncertain(), { value: {} }]);
    const result = flags
      ? await call('update-email', { action, ids })
      : await call('apply-category', {
          action,
          messageIds: ids,
          categories: ['X'],
        });
    expect(result._meta.errors).toMatchObject([
      { id: 'm1', unconfirmed: true },
    ]);
    const text = result.content[0].text;
    expect(text).toMatch(/404 Gone/);
    expect(text).toMatch(/first attempt/i);
    expect(text).toMatch(/Next step: .*may have been changed.*Check/);
    expect(text).not.toMatch(/then retry/);
  }
);

test('apply-category: a retried GET alongside an uncertain PATCH', async () => {
  callGraphAPIBatch
    .mockResolvedValueOnce([
      { error: failure(404, 'Gone', true) },
      { value: { categories: [] } },
    ])
    .mockResolvedValueOnce([uncertain()]);
  const text = await run('apply-category', {
    action: 'add',
    messageIds: ['m1', 'm2'],
    categories: ['X'],
  });
  expect(text).toMatch(/Message 2 .*404 Gone.*may have been/);
  expect(text).not.toMatch(/Message 1 .*may have been/);
  expect(text).toMatch(/current message ID/);
});

describe.each(['add', 'remove', 'set'])(
  'apply-category %s after a 5xx then 412',
  (action) => {
    const args = { action, messageId: 'm', categories: ['X'] };
    const current = { value: { categories: action === 'remove' ? ['X'] : [] } };

    beforeEach(() => {
      // No PATCH requests when the second read fails.
      callGraphAPIBatch.mockResolvedValue([]);
      if (action !== 'set') callGraphAPIBatch.mockResolvedValueOnce([current]);
      callGraphAPIBatch.mockResolvedValueOnce([
        { error: failure(412, 'Conflict', true), unconfirmed: true },
      ]);
    });

    const refusals = [
      [403, 'ErrorAccessDenied', /auth.*action=about/],
      [404, 'ErrorItemNotFound', /current message ID/],
      [429, 'TooManyRequests', /900 seconds/],
    ];

    async function refused(status, code, advice, settled) {
      const error = failure(status, code);
      if (status === 429) error.retryAfter = 900;
      callGraphAPIBatch.mockResolvedValueOnce([{ error }]);
      const result = await call('apply-category', args);
      const text = result.content[0].text;
      const [item] = result._meta.errors;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private response');
      expect(text).toContain(`${status} ${code}`);
      expect(item.error).toContain(`${status} ${code}`);
      if (settled || status !== 404) expect(text).toMatch(advice);
      if (settled) {
        expect(item).not.toHaveProperty('unconfirmed');
        expect(text).not.toMatch(/first attempt|may have been/);
      } else {
        expect(item.unconfirmed).toBe(true);
        expect(text).toContain('first attempt');
        expect(text).toMatch(/Check whether the change was made/);
      }
    }

    test.each(refusals)('second PATCH fails with %i', async (...refusal) => {
      if (action !== 'set') callGraphAPIBatch.mockResolvedValueOnce([current]);
      await refused(...refusal, action !== 'set');
    });

    if (action !== 'set') {
      test.each(refusals)('second GET fails with %i', async (...refusal) => {
        await refused(...refusal, false);
      });

      test('a second read showing the change needs no more writes', async () => {
        const categories = action === 'add' ? ['X'] : [];
        callGraphAPIBatch.mockImplementation((_, requests) =>
          requests.map(() => ({ value: { categories } }))
        );
        const result = await call('apply-category', args);
        expect(result._meta.results).toEqual([
          { id: 'm', success: true, categories },
        ]);
        expect(
          callGraphAPIBatch.mock.calls.flatMap(([, batch]) =>
            batch.map((r) => r.method)
          )
        ).toEqual(['GET', 'PATCH', 'GET']);
      });
    }
  }
);

test('a second refusal cannot rule out the first category write (#570)', async () => {
  callGraphAPIBatch
    .mockResolvedValueOnce([
      { error: failure(412, 'Conflict', true), unconfirmed: true },
    ])
    .mockResolvedValueOnce([{ error: failure(404, 'Gone') }]);
  const result = await call('apply-category', {
    action: 'set',
    messageId: 'm',
    categories: ['X'],
  });
  expect(result._meta.errors[0].unconfirmed).toBe(true);
  expect(result.content[0].text).toMatch(/first attempt/i);
  expect(result.content[0].text).toMatch(/check/i);
});

test.each([
  [failure(404, 'Gone', true), /may have been set/],
  [failure(400, 'ErrorInvalidRecipients'), /check each recipient address/i],
])('finishing a forward after creation: %j', async (error, hint) => {
  callGraphAPI.mockResolvedValueOnce({ id: 'new' });
  writeError = error;
  const text = await run('draft', {
    action: 'forward',
    id: 'm',
    to: team,
    cc: team,
  });
  expect(text).toMatch(hint);
  expect(text).not.toContain('then retry');
});

test('the first attempt to discard a refused reply may have worked', async () => {
  const prior = process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'elsewhere.test';
  try {
    callGraphAPI.mockResolvedValueOnce({
      id: 'new',
      toRecipients: [{ emailAddress: { address: team } }],
      ccRecipients: [],
      bccRecipients: [],
    });
    writeError = failure(404, 'Gone', true);
    const text = await run('draft', { action: 'reply', id: 'm' });
    expect(text).toMatch(/may have been deleted/);
    expect(text).toContain('Do not send it');
  } finally {
    if (prior === undefined) delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
    else process.env.OUTLOOK_ALLOWED_RECIPIENTS = prior;
  }
});

const categoryUpdate = { action: 'update', id: 'c', color: 'preset1' };

test.each([
  ['manage-rules', { action: 'update', ruleId: 'r', name: 'New' }],
  ['manage-rules', { action: 'reorder', ruleId: 'r', sequence: 2 }],
  ['manage-category', categoryUpdate],
  ['manage-focused-inbox', override],
  ['manage-focused-inbox', { ...override, emailAddress: 'other@example.com' }],
  ['update-email', { action: 'mark-read', id: 'd' }],
  ['update-email', { action: 'mark-unread', id: 'd' }],
])('%s %j: safe to set again', async (tool, args) => {
  for (writeError of [
    failure(504),
    failure(408),
    failure(undefined),
    failure(504, undefined, true),
  ]) {
    const text = await run(tool, args);
    expect(text).toContain('wait a minute, then retry');
    expect(text).not.toMatch(/may have been|first attempt/);
  }
});

test.each(['flag', 'unflag', 'complete', 'set', 'add', 'remove'])(
  '%s keeps ordinary batch advice and uncertainty metadata',
  async (action) => {
    const flags = ['flag', 'unflag', 'complete'].includes(action);
    if (action === 'complete') {
      callGraphAPIBatch.mockResolvedValueOnce([
        { value: { flag: { flagStatus: 'flagged' } } },
      ]);
    }
    if (['add', 'remove'].includes(action)) {
      callGraphAPIBatch.mockResolvedValueOnce([
        { value: { categories: ['X'] } },
      ]);
    }
    callGraphAPIBatch.mockResolvedValueOnce([
      { error: failure(504), unconfirmed: true },
    ]);
    const result = flags
      ? await call('update-email', { action, id: 'm' })
      : await call('apply-category', {
          action,
          messageId: 'm',
          categories: ['X'],
        });
    expect(result._meta.errors[0].unconfirmed).toBe(true);
    expect(result.content[0].text).toContain('wait a minute, then retry');
    expect(result.content[0].text).not.toMatch(/may have been|first attempt/);
  }
);

test.each([401, 403])(
  'a %i retry keeps the account step and the check',
  async (status) => {
    writeError = failure(status, undefined, true);
    const account = status === 401 ? /action=authenticate/ : /action=about/;
    for (const [tool, args, check] of [
      [
        'send-email',
        { ...mail, sharedMailbox: team },
        /check Sent Items.*sharedMailbox=team/,
      ],
      [
        'send-email',
        { ...mail, sharedMailbox: team, saveToSentItems: false },
        /absence proves nothing/,
      ],
      ['manage-category', categoryUpdate, /manage-category.*action=list/],
      [
        'draft',
        { action: 'send', id: 'd', sharedMailbox: team },
        /check Sent Items.*sharedMailbox=team/,
      ],
    ]) {
      const text = await run(tool, args);
      expect(text).toMatch(/first attempt/);
      expect(text).toMatch(check);
      expect(text).toMatch(account);
    }
  }
);

test.each([
  [
    'manage-category',
    categoryUpdate,
    { color: 'preset1', displayName: { toString: null } },
  ],
  [
    'mailbox-settings',
    { action: 'set-working-hours', startTime: '09:00' },
    { startTime: '09:00:00', daysOfWeek: [null] },
  ],
])(
  '%s: accepted changes survive read-back and formatting failures',
  async (tool, args, malformed) => {
    for (const stage of ['read', 'format']) {
      callGraphAPI.mockResolvedValueOnce({});
      if (stage === 'read') {
        callGraphAPI.mockRejectedValueOnce(failure(404, 'Gone', true));
      } else {
        callGraphAPI.mockResolvedValueOnce(malformed);
      }
      const result = await call(tool, args);
      expect(result.isError).not.toBe(true);
      expect(result._meta.confirmed).toBe(false);
      if (tool === 'manage-category') expect(result._meta.categoryId).toBe('c');
      expect(result.content[0].text).toContain('was accepted');
      expect(result.content[0].text).not.toMatch(
        /first attempt|may have been (made|changed)/
      );
    }
  }
);

test.each([400, 403, 504])(
  'a failed override delete names the removal (%i, #608)',
  async (status) => {
    writeError = failure(status);
    const text = await run('manage-focused-inbox', {
      ...override,
      action: 'delete',
    });
    expect(text).toMatch(
      /removing Focused Inbox override|Focused Inbox override removal/i
    );
    expect(text).not.toMatch(/setting Focused Inbox override/);
  }
);
