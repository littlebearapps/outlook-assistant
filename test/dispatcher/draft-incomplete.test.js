/** A missing recipient list is different from an empty one (#573). */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const dispatch = createRequestHandler(TOOLS);
const saved = process.env.OUTLOOK_ALLOWED_RECIPIENTS;
const ann = { emailAddress: { address: 'ann@example.com' } };
const eve = { emailAddress: { address: 'eve@outside.test' } };
const draft = {
  id: 'new',
  isDraft: true,
  '@odata.etag': 'W/"1"',
  toRecipients: [ann],
  ccRecipients: [],
  bccRecipients: [],
};
const methods = () => callGraphAPI.mock.calls.map(([, method]) => method);

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue('token');
  process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
  callGraphAPI.mockReset().mockResolvedValue({});
});

afterEach(() => {
  console.error.mockRestore();
  if (saved === undefined) delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  else process.env.OUTLOOK_ALLOWED_RECIPIENTS = saved;
});

async function call(action, extra = {}) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'draft', arguments: { action, id: 'm', ...extra } },
  });
  const text = result.content[0].text;
  expect(text).not.toContain('undefined');
  for (const [, , path] of callGraphAPI.mock.calls) {
    expect(path).not.toContain('undefined');
  }
  if (result.isError) expect(text).toContain('Next step:');
  return { ...result, text };
}

test.each([
  ['ordinary text', 'Old', false, '**Old body**: replaced'],
  ['a replacement', 'Old', true, '**Quoted thread**: not kept (replaceThread)'],
  [
    'a kept thread',
    'Old<hr><div id="divRplyFwdMsg">Older</div>',
    false,
    '**Quoted thread**: kept',
  ],
])(
  'an update without a returned ID still explains %s',
  async (_label, content, replaceThread, note) => {
    callGraphAPI.mockResolvedValueOnce({
      ...draft,
      body: { contentType: 'html', content },
    });
    const result = await call('update', { body: 'New', replaceThread });
    expect(result.isError).toBeUndefined();
    expect(result._meta).toMatchObject({ confirmed: false, draftId: 'new' });
    expect(result.text).toContain(note);
    expect(result.text).toContain('returned no draft ID');
    expect(result.text).not.toContain('reading it back failed');
    expect(result.text).toMatch(/Next step: .*read-email/);
    expect(methods()).toEqual(['GET', 'PATCH']);
  }
);

test.each([
  ['to', undefined],
  ['cc', null],
  ['bcc', {}],
])('send needs the %s list to check the allowlist', async (name, value) => {
  callGraphAPI.mockResolvedValueOnce({
    ...draft,
    [`${name}Recipients`]: value,
  });
  const result = await call('send');
  expect(result.isError).toBe(true);
  expect(result.text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
  expect(result.text).toContain(`${name} could not be read`);
  expect(result.text).toContain('unchanged and still in Drafts');
  expect(methods()).toEqual(['GET']);
});

test('send names both missing lists', async () => {
  callGraphAPI.mockResolvedValueOnce({ isDraft: true, toRecipients: [ann] });
  expect((await call('send')).text).toContain('cc and bcc');
  expect(methods()).toEqual(['GET']);
});

test('a visible blocked address still explains a send refusal', async () => {
  callGraphAPI.mockResolvedValueOnce({ isDraft: true, toRecipients: [eve] });
  const { text } = await call('send');
  expect(text).toContain('eve@outside.test');
  expect(text).toContain('cc and bcc');
  expect(methods()).toEqual(['GET']);
});

test('without an allowlist, send needs neither lists nor a returned ID', async () => {
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  callGraphAPI.mockResolvedValueOnce({ isDraft: true });
  const result = await call('send');
  expect(result.isError).toBeUndefined();
  expect(result.text).toContain('Draft sent successfully');
  expect(result.text).toContain('`m`');
  expect(methods()).toEqual(['GET', 'POST']);
});

test.each(['reply', 'reply-all'])(
  '%s discards a draft with an unchecked list',
  async (action) => {
    callGraphAPI
      .mockResolvedValueOnce({ id: 'new' })
      .mockResolvedValueOnce({ ...draft, bccRecipients: null });
    const result = await call(action);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/could not be checked.*deleted/);
    expect(methods()).toEqual(['POST', 'GET', 'DELETE']);
    expect(callGraphAPI.mock.calls.at(-1)[2]).toBe('me/messages/new');
  }
);

test.each(['create', 'GET'])(
  'a blocked person visible only on %s is named',
  async (where) => {
    const blocked = { toRecipients: [eve] };
    callGraphAPI
      .mockResolvedValueOnce({ id: 'new', ...(where === 'create' && blocked) })
      .mockResolvedValueOnce(where === 'GET' ? blocked : { ccRecipients: [] });
    const result = await call('reply');
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/eve@outside.test.*does not allow.*deleted/);
    expect(methods().at(-1)).toBe('DELETE');
  }
);

test('a partial version lookup keeps a fully checked draft unfinished', async () => {
  callGraphAPI
    .mockResolvedValueOnce({ ...draft, '@odata.etag': null })
    .mockResolvedValueOnce({ ...draft, ccRecipients: null });
  const result = await call('reply', { cc: 'jo@example.com' });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('in Drafts with ID `new`');
  expect(methods()).toEqual(['POST', 'GET']);
});

test.each(['to', 'cc', 'bcc'])(
  'never add to an unread %s list without an allowlist',
  async (name) => {
    delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
    callGraphAPI
      .mockResolvedValueOnce({ id: 'new' })
      .mockResolvedValueOnce({ ...draft, [`${name}Recipients`]: undefined });
    const result = await call('reply-all', { [name]: 'jo@example.com' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`${name} could not be set`);
    expect(result.text).toContain('in Drafts with ID `new`');
    expect(methods()).toEqual(['POST', 'GET']);
  }
);

test('adding cc alone needs only cc without an allowlist', async () => {
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  callGraphAPI
    .mockResolvedValueOnce({ id: 'new' })
    .mockResolvedValueOnce({ ccRecipients: [ann], '@odata.etag': 'W/"2"' });
  expect(
    (await call('reply', { cc: 'jo@example.com' })).isError
  ).toBeUndefined();
  expect(methods()).toEqual(['POST', 'GET', 'PATCH']);
  expect(callGraphAPI.mock.calls[2][3].ccRecipients).toEqual([
    ann,
    { emailAddress: { address: 'jo@example.com' } },
  ]);
});

test.each(['reply', 'forward'])(
  '%s keeps known fields after an incomplete PATCH',
  async (action) => {
    callGraphAPI
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ id: null, toRecipients: undefined });
    const result = await call(action, {
      subject: 'Plans',
      to: 'ann@example.com',
    });
    expect(result._meta.draftId).toBe('new');
    expect(result.text).toContain('ann@example.com');
    expect(methods()).toEqual(['POST', 'PATCH']);
  }
);

test('an empty forward answer never leads to a PATCH', async () => {
  const result = await call('forward', {
    subject: 'Plans',
    to: 'ann@example.com',
  });
  expect(result.isError).toBe(true);
  expect(result.text).toContain('look in Drafts');
  expect(methods()).toEqual(['POST']);
});

test.each([
  ['reply-all', 'cc', null],
  ['reply-all', 'cc', [null]],
  ['reply', 'to', undefined],
  ['forward', 'bcc', {}],
])('%s does not show stale %s after a PATCH', async (action, name, value) => {
  const field = `${name}Recipients`;
  const old = { emailAddress: { address: 'old@example.com' } };
  callGraphAPI
    .mockResolvedValueOnce({ ...draft, [field]: [old] })
    .mockResolvedValueOnce({ id: 'new', subject: 'New', [field]: value });
  const result = await call(action, {
    ...(action === 'forward' && { to: 'ann@example.com' }),
    [name]: 'new@example.com',
    subject: 'New',
  });
  expect(methods()).toEqual(['POST', 'PATCH']);
  expect(callGraphAPI.mock.calls[1][3][field]).toHaveLength(
    action === 'forward' ? 1 : 2
  );
  expect(result.isError).toBeUndefined();
  expect(result.text).not.toContain('old@example.com');
  expect(result.text).toContain('**Subject**: New');
  expect(result.text).toContain(`did not confirm ${name}`);
  expect(result.text).toMatch(/Next step: .*Outlook/);
  expect(result._meta).toMatchObject({ draftId: 'new', confirmed: false });
});

test('an omitted subject and unreadable importance are both unconfirmed', async () => {
  callGraphAPI
    .mockResolvedValueOnce({ ...draft, subject: 'Old', importance: 'high' })
    .mockResolvedValueOnce({ id: 'new', importance: {} });
  const result = await call('forward', {
    to: 'ann@example.com',
    subject: 'New',
    importance: 'low',
  });
  expect(methods()).toEqual(['POST', 'PATCH']);
  expect(result.text).not.toMatch(/Old|high|object Object/);
  expect(result.text).toContain('did not confirm subject and importance');
  expect(result.text).toContain('ann@example.com');
  expect(result._meta).toMatchObject({ draftId: 'new', confirmed: false });
});
