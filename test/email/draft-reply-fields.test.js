/**
 * Every field given to a draft action is applied, or the call is refused by
 * name before any request (#505). Reply, reply-all and forward used to drop
 * cc, bcc, subject and importance (and `to` on replies) and report success.
 *
 * Modules are reloaded per test so each starts with fresh rate-limit counters.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const ENV_KEYS = [
  'OUTLOOK_ALLOWED_RECIPIENTS',
  'OUTLOOK_MAX_DRAFT_PER_SESSION',
  'OUTLOOK_MAX_EMAILS_PER_SESSION',
];
const TEAM = 'team@example.com';

const person = (address, name = address) => ({
  emailAddress: { name, address },
});
const plain = (address) => ({ emailAddress: { address } });
const ANN = person('ann@example.com', 'Ann');
const BEN = person('ben@example.com', 'Ben');

let handleDraft;
let callGraphAPI;
let ensureAuthenticated;
let config;
let savedEnv;
/** The draft as Graph holds it, and what each kind of request does to it. */
let stored;
let failures;

const graphError = (status, extra = {}) =>
  Object.assign(new Error(`API call failed with status ${status}: {}`), {
    status,
    ...extra,
  });

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  jest.resetModules();
  handleDraft = require('../../email/draft');
  config = require('../../config');
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
  jest.spyOn(console, 'error').mockImplementation();

  stored = {
    id: 'new-1',
    '@odata.etag': 'W/"v1"',
    isDraft: true,
    subject: 'RE: Plans',
    importance: 'normal',
    toRecipients: [ANN],
    ccRecipients: [],
    bccRecipients: [],
  };
  failures = {};
  callGraphAPI.mockImplementation(async (_t, method, _path, data) => {
    if (failures[method]) throw failures[method];
    if (method === 'PATCH') stored = { ...stored, ...data };
    return method === 'DELETE' ? undefined : stored;
  });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  console.error.mockRestore();
});

const requests = () =>
  callGraphAPI.mock.calls.map(([, method, path]) => `${method} ${path}`);
const patched = () =>
  callGraphAPI.mock.calls
    .filter(([, method]) => method === 'PATCH')
    .map(([, , , data]) => data);
const textOf = (result) => result.content[0].text;

describe('reply and reply-all', () => {
  test.each([
    ['reply', 'createReply'],
    ['reply-all', 'createReplyAll'],
  ])('%s applies cc, bcc, subject and importance', async (action, endpoint) => {
    const result = await handleDraft({
      action,
      id: 'm-1',
      cc: 'cat@example.com',
      bcc: 'dan@example.com, eve@example.com',
      subject: 'Plans, take two',
      importance: 'high',
      comment: 'hi',
    });

    expect(result.isError).toBeUndefined();
    expect(callGraphAPI.mock.calls[0].slice(1, 4)).toEqual([
      'POST',
      `me/messages/m-1/${endpoint}`,
      { comment: 'hi' },
    ]);
    expect(requests()).toHaveLength(2);
    expect(patched()).toEqual([
      {
        subject: 'Plans, take two',
        importance: 'high',
        ccRecipients: [plain('cat@example.com')],
        bccRecipients: [plain('dan@example.com'), plain('eve@example.com')],
      },
    ]);
    const text = textOf(result);
    expect(text).toMatch(/draft created\./);
    expect(text).toContain('**Subject**: Plans, take two');
    expect(text).toContain('**To**: ann@example.com');
    expect(text).toContain('**Cc**: cat@example.com');
    expect(text).toContain('**Bcc**: dan@example.com, eve@example.com');
    expect(text).toContain('**Importance**: high');
  });

  test('to and cc are added to the people Outlook filled in, once each', async () => {
    stored.ccRecipients = [BEN];
    await handleDraft({
      action: 'reply-all',
      id: 'm-1',
      to: 'ANN@example.com, fay@example.com, fay@example.com',
      cc: 'cat@example.com',
    });
    expect(patched()).toEqual([
      {
        toRecipients: [ANN, plain('fay@example.com')],
        ccRecipients: [BEN, plain('cat@example.com')],
      },
    ]);
  });

  test('people are added only to the version that was read', async () => {
    await handleDraft({ action: 'reply', id: 'm-1', cc: 'cat@x.com' });
    const patch = callGraphAPI.mock.calls.find(([, m]) => m === 'PATCH');
    expect(patch.slice(4)).toEqual([{}, { 'If-Match': 'W/"v1"' }]);
  });

  test('without a version, nobody is added and the draft is kept', async () => {
    delete stored['@odata.etag'];
    const result = await handleDraft({
      action: 'reply',
      id: 'm-1',
      cc: 'cat@x.com',
    });
    expect(textOf(result)).toMatch(/cc could not be set.*gave no version/);
    expect(requests().some((r) => r.startsWith('DELETE'))).toBe(false);
    expect(patched()).toEqual([]);
  });

  test('someone already on the reply needs no second write', async () => {
    const result = await handleDraft({
      action: 'reply',
      id: 'm-1',
      to: 'ann@example.com',
    });
    expect(result.isError).toBeUndefined();
    expect(requests()).toEqual(['POST me/messages/m-1/createReply']);
  });

  test('names the filled-in people even when nothing had to be written', async () => {
    callGraphAPI.mockImplementationOnce(async () => ({ id: 'new-1' }));
    stored.ccRecipients = [BEN];
    const result = await handleDraft({
      action: 'reply-all',
      id: 'm-1',
      cc: 'ben@example.com',
    });
    expect(patched()).toEqual([]);
    expect(textOf(result)).toMatch(/To.*ann@example\.com[^]*Cc.*ben@example/);
  });

  test('reads the filled-in people when Graph left them out of its answer', async () => {
    callGraphAPI.mockImplementationOnce(async () => ({ id: 'new-1' }));
    stored.ccRecipients = [BEN];
    await handleDraft({ action: 'reply-all', id: 'm-1', cc: 'cat@x.com' });
    expect(requests()).toEqual([
      'POST me/messages/m-1/createReplyAll',
      'GET me/messages/new-1',
      'PATCH me/messages/new-1',
    ]);
    expect(patched()).toEqual([{ ccRecipients: [BEN, plain('cat@x.com')] }]);
  });

  test.each(['to', 'cc', 'bcc', 'subject'])(
    'a blank %s counts as left out, and what Outlook filled in stays',
    async (field) => {
      for (const blank of ['', '  ']) {
        callGraphAPI.mockClear();
        const result = await handleDraft({
          action: 'reply-all',
          id: 'm-1',
          comment: 'hi',
          [field]: blank,
        });
        expect(result.isError).toBeUndefined();
        expect(requests()).toEqual(['POST me/messages/m-1/createReplyAll']);
        expect(textOf(result)).toContain('RE: Plans');
      }
    }
  );

  test('works in a shared mailbox, keeping its From', async () => {
    const mode = config.SHARED_MAILBOX_MODE;
    config.SHARED_MAILBOX_MODE = 'send';
    try {
      const result = await handleDraft({
        action: 'reply',
        id: 'm-1',
        cc: 'cat@example.com',
        sharedMailbox: TEAM,
      });
      expect(result.isError).toBeUndefined();
      expect(requests()).toEqual([
        `POST users/${TEAM}/messages/m-1/createReply`,
        `PATCH users/${TEAM}/messages/new-1`,
      ]);
      expect(callGraphAPI.mock.calls[0][3]).toEqual({
        message: { from: plain(TEAM) },
      });
    } finally {
      config.SHARED_MAILBOX_MODE = mode;
    }
  });
});

describe('forward', () => {
  test('applies cc, bcc, subject and importance', async () => {
    stored.toRecipients = [plain('a@example.com')];
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: 'a@example.com',
      cc: 'b@example.com',
      bcc: 'c@example.com',
      subject: 'S',
      importance: 'low',
      comment: 'hi',
    });
    expect(callGraphAPI.mock.calls[0].slice(1, 4)).toEqual([
      'POST',
      'me/messages/m-1/createForward',
      { toRecipients: [plain('a@example.com')], comment: 'hi' },
    ]);
    expect(patched()).toEqual([
      {
        subject: 'S',
        importance: 'low',
        ccRecipients: [plain('b@example.com')],
        bccRecipients: [plain('c@example.com')],
      },
    ]);
    expect(textOf(result)).toMatch(/Forward draft created\.[^]*b@example\.com/);
  });

  test('a blank cc, bcc or subject counts as left out', async () => {
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: 'a@example.com',
      cc: '',
      bcc: '',
      subject: '',
    });
    expect(result.isError).toBeUndefined();
    expect(requests()).toHaveLength(1);
  });

  test('a blank to is refused', async () => {
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: ' ',
    });
    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe('the recipient allowlist covers what is added', () => {
  beforeEach(() => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
  });

  test.each([
    ['reply', 'to'],
    ['reply', 'cc'],
    ['reply-all', 'bcc'],
    ['forward', 'cc'],
    ['forward', 'bcc'],
  ])('%s with a blocked %s makes no request', async (action, field) => {
    const result = await handleDraft({
      action,
      id: 'm-1',
      ...(action === 'forward' && { to: 'a@example.com' }),
      [field]: 'mallory@elsewhere.test',
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('mallory@elsewhere.test');
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('a filled-in person who is blocked still deletes the draft, unpatched', async () => {
    stored.ccRecipients = [person('eve@outside.test')];
    process.env.OUTLOOK_MAX_DRAFT_PER_SESSION = '1';
    const blocked = await handleDraft({
      action: 'reply-all',
      id: 'm-1',
      cc: 'cat@example.com',
      subject: 'S',
    });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain('eve@outside.test');
    expect(requests()).toEqual([
      'POST me/messages/m-1/createReplyAll',
      'DELETE me/messages/new-1',
    ]);
    // Nothing was kept, so the slot is free again
    stored.ccRecipients = [];
    const next = await handleDraft({ action: 'reply', id: 'm-1' });
    expect(next.isError).toBeUndefined();
  });
});

describe('a new reply the allowlist refuses, when it cannot be deleted', () => {
  beforeEach(() => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'allowed.test';
    process.env.OUTLOOK_MAX_DRAFT_PER_SESSION = '1';
  });

  test.each([
    [graphError(400), /could not be deleted.*still in Drafts with ID `new-1`/],
    [graphError(503), /may not have been deleted.*may still be in Drafts/],
    [graphError(404), /not there to delete.*moved to another folder/],
  ])('%s: the result says so and the slot is kept', async (error, wording) => {
    failures.DELETE = error;
    const text = textOf(await handleDraft({ action: 'reply', id: 'm-1' }));
    expect(text).toMatch(wording);
    expect(text).toContain('Do not send it.');
    expect(text).not.toContain('was deleted, so');
    delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
    const next = await handleDraft({ action: 'reply', id: 'm-1' });
    expect(textOf(next)).toContain('Rate limit reached');
  });
});

describe('when the draft exists but the fields cannot be set', () => {
  const reply = (extra) =>
    handleDraft({
      action: 'reply',
      id: 'm-1',
      cc: 'cat@example.com',
      subject: 'S',
      ...extra,
    });

  const deletes = () => requests().filter((r) => r.startsWith('DELETE'));

  test.each([
    [400, /could not be set on it \([^)]*400[^)]*\)/],
    [500, /500.*though they may have been set/],
    [412, /changed somewhere else in the meantime\)/],
  ])('on a %i the draft is kept and reported', async (status, reason) => {
    process.env.OUTLOOK_MAX_DRAFT_PER_SESSION = '1';
    failures.PATCH = graphError(status);
    const result = await reply();
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toMatch(/subject and cc could not be set/);
    expect(text).toMatch(reason);
    expect(text).toMatch(
      /in Drafts with ID `new-1`\. When last read it had to: ann@/
    );
    expect(text).toMatch(/Read the draft first/);
    expect(text).toMatch(
      /in Outlook, or .*counts towards the draft session limit/
    );
    expect(text).toMatch(/action=update id=new-1.*replace the whole list/);
    expect(text).toContain('second draft');
    expect(text).not.toContain('API call failed');
    expect(deletes()).toEqual([]);
    // The draft exists, so it counts
    failures = {};
    expect(textOf(await reply())).toContain('Rate limit reached');
  });

  test('on a 404 it is not said to be in Drafts', async () => {
    failures.PATCH = graphError(404);
    const text = textOf(await reply());
    expect(text).toMatch(/not found when subject and cc.*moved or deleted/);
    expect(text).not.toMatch(/is in Drafts|id=new-1/);
    expect(deletes()).toEqual([]);
  });

  test.each(['example.com', undefined])(
    'a draft gone before it could be read is not said to be in Drafts (allowlist %s)',
    async (allowlist) => {
      if (allowlist) process.env.OUTLOOK_ALLOWED_RECIPIENTS = allowlist;
      delete stored['@odata.etag'];
      failures.GET = graphError(404);
      const text = textOf(await reply());
      expect(text).toMatch(/not found when.*moved or deleted/);
      expect(text).not.toContain('is in Drafts');
      expect(deletes()).toEqual([]);
    }
  );

  test('lists that could not be read are not passed off as empty', async () => {
    const { toRecipients } = stored;
    callGraphAPI.mockImplementationOnce(async () => ({
      id: 'new-1',
      toRecipients,
    }));
    failures.GET = graphError(503);
    const text = textOf(await reply());
    expect(text).toContain('When last read it had to: ann@example.com.');
    expect(text).toContain('Who is on its cc and bcc could not be read.');
  });

  test('recipients that passed the allowlist are not deleted for want of a version', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
    delete stored['@odata.etag'];
    failures.GET = graphError(503);
    expect(textOf(await reply())).toMatch(/could not be set/);
    expect(deletes()).toEqual([]);
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'cat@example.com';
    expect(textOf(await reply())).toContain('was deleted');
  });

  test('an edit made between two tries is kept too', async () => {
    failures.PATCH = graphError(412, { afterServerError: true });
    const text = textOf(await reply());
    expect(text).toMatch(/changed somewhere else.*may have been set/);
    expect(deletes()).toEqual([]);
  });

  test.each([
    ['reply', { subject: 'S', importance: 'high' }],
    ['forward', { to: 'a@example.com', cc: 'c@example.com' }],
  ])('%s sets %j only on the version created', async (action, args) => {
    await handleDraft({ action, id: 'm-1', ...args });
    const patch = callGraphAPI.mock.calls.find(([, m]) => m === 'PATCH');
    expect(patch.slice(4)).toEqual([{}, { 'If-Match': 'W/"v1"' }]);
  });

  test('unreadable filled-in people: nothing is overwritten', async () => {
    callGraphAPI.mockImplementationOnce(async () => ({ id: 'new-1' }));
    failures.GET = graphError(500);
    const result = await reply();
    expect(result.isError).toBe(true);
    expect(patched()).toEqual([]);
    expect(textOf(result)).toContain('could not be set');
    expect(deletes()).toEqual([]);
  });

  test('a forward is handled the same way', async () => {
    failures.PATCH = graphError(400);
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: 'a@example.com',
      bcc: 'b@example.com',
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/forward draft[^]*bcc could not be set/);
    expect(deletes()).toEqual([]);
  });

  test('a 403 as a shared mailbox gives the permission steps', async () => {
    const mode = config.SHARED_MAILBOX_MODE;
    config.SHARED_MAILBOX_MODE = 'send';
    try {
      failures.PATCH = graphError(403, { graphCode: 'ErrorAccessDenied' });
      const text = textOf(await reply({ sharedMailbox: TEAM }));
      expect(text).toContain('Full Access');
      expect(text).toContain(`in the Drafts of ${TEAM} with ID`);
    } finally {
      config.SHARED_MAILBOX_MODE = mode;
    }
  });
});

// The draft was just created in that mailbox, so 404 ErrorInvalidUser proves
// neither a mistyped address nor a missing draft (#499).
describe('404 ErrorInvalidUser on a draft just created in a shared mailbox', () => {
  let mode;
  beforeEach(() => {
    mode = config.SHARED_MAILBOX_MODE;
    config.SHARED_MAILBOX_MODE = 'send';
  });
  afterEach(() => {
    config.SHARED_MAILBOX_MODE = mode;
  });
  const reply = () =>
    handleDraft({
      action: 'reply',
      id: 'm-1',
      cc: 'cat@example.com',
      sharedMailbox: TEAM,
    });
  const unknownUser = () => graphError(404, { graphCode: 'ErrorInvalidUser' });

  test.each(['PATCH', 'GET'])(
    'on the %s: the draft is reported by its ID, not as moved',
    async (method) => {
      if (method === 'GET') delete stored['@odata.etag'];
      failures[method] = unknownUser();
      const text = textOf(await reply());
      expect(text).toContain('could not be set on it (404 ErrorInvalidUser)');
      expect(text).toContain(`in the Drafts of ${TEAM} with ID \`new-1\``);
      expect(text).not.toMatch(/moved or deleted|spelling/);
    }
  );

  test('on the delete of a refused draft: it is still there', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'cat@example.com';
    failures.DELETE = unknownUser();
    const text = textOf(await reply());
    expect(text).toContain(
      `could not be deleted (404 ErrorInvalidUser), so it is still in the Drafts of ${TEAM} with ID \`new-1\``
    );
    expect(text).not.toMatch(/not there to delete|spelling/);
  });
});

describe('a field the action does not take is refused by name', () => {
  test.each([
    ['send', { subject: 'S' }, 'subject'],
    ['send', { cc: '', subject: 'S' }, 'take subject.'],
    ['send', { body: 'B', importance: 'high' }, 'body and importance'],
    ['send', { checkRecipients: true }, 'checkRecipients'],
    ['delete', { to: 'a@example.com' }, 'to'],
    ['create', { comment: 'hi' }, 'comment'],
    ['create', { id: 'd-1' }, 'id'],
    ['create', { bodyFormat: 'html' }, 'bodyFormat'],
    ['update', { subject: 'S', comment: 'hi' }, 'comment'],
    ['update', { subject: 'S', checkRecipients: true }, 'checkRecipients'],
    ['update', { subject: 'S', replaceThread: true }, 'replaceThread'],
    ['reply', { checkRecipients: true }, 'checkRecipients'],
    ['reply-all', { replaceThread: true }, 'replaceThread'],
    ['forward', { to: 'a@x.com', checkRecipients: true }, 'checkRecipients'],
  ])('%s with %j', async (action, args, named) => {
    const result = await handleDraft({
      action,
      ...(action !== 'create' && { id: 'd-1' }),
      ...args,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(named);
    expect(textOf(result)).toMatch(/nothing was (sent or )?changed/i);
    expect(textOf(result)).toContain('Next step:');
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test.each([
    ['send', { checkRecipients: false, comment: '' }],
    ['create', { id: '', comment: '', subject: 'S' }],
    ['update', { comment: '', replaceThread: false, subject: 'S' }],
    ['delete', { subject: null, cc: undefined }],
    ['send', { to: '', cc: '', bcc: '', subject: '', body: '' }],
    ['delete', { to: '', cc: '', bcc: '', subject: '', body: ' ' }],
  ])('%s with %j has nothing to refuse', async (action, args) => {
    const result = await handleDraft({
      action,
      ...(action !== 'create' && { id: 'd-1' }),
      ...args,
    });
    expect(result.isError).toBeUndefined();
  });
});

test.each([
  ['create', { to: 'a@example.com', subject: 'S' }],
  ['reply', { id: 'm-1', comment: 'hi' }],
  ['reply-all', { id: 'm-1', comment: 'hi' }],
  ['forward', { id: 'm-1', to: 'a@example.com' }],
])('%s: a lost answer may have left a draft', async (action, args) => {
  failures = {
    POST: Object.assign(new Error('Network error during API call: x'), {
      code: 'ETIMEDOUT',
    }),
  };
  const text = textOf(await handleDraft({ action, ...args }));
  expect(text).toMatch(/may have been created.*look in Drafts first/);
  failures = { POST: graphError(400) };
  expect(textOf(await handleDraft({ action, ...args }))).not.toMatch(
    /may have been created/
  );
});
