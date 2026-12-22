/**
 * `bodyFormat` on send-email and draft (#404): the chosen format is sent, the
 * guess when it is left out is fixed, and both are visible to the caller.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const handleSendEmail = require('../../email/send');
const handleDraft = require('../../email/draft');

const TO = 'ann@example.com';
const DRAFT = {
  id: 'd-1',
  isDraft: true,
  subject: 'Hi',
  toRecipients: [{ emailAddress: { address: TO } }],
};

beforeEach(() => {
  callGraphAPI.mockReset().mockResolvedValue(DRAFT);
  ensureAuthenticated.mockReset().mockResolvedValue('test_token');
  jest.spyOn(console, 'error').mockImplementation();
});
afterEach(() => console.error.mockRestore());

/** Every call that takes a body: how to make it, and the body it sends. */
const CALLS = {
  'send-email': (args) => handleSendEmail({ to: TO, subject: 'Hi', ...args }),
  'draft create': (args) => handleDraft({ action: 'create', ...args }),
  'draft update': (args) =>
    handleDraft({ action: 'update', id: 'd-1', ...args }),
  'draft reply': (args) => handleDraft({ action: 'reply', id: 'm-1', ...args }),
  'draft reply-all': (args) =>
    handleDraft({ action: 'reply-all', id: 'm-1', ...args }),
  'draft forward': (args) =>
    handleDraft({ action: 'forward', id: 'm-1', to: TO, ...args }),
};
const names = Object.keys(CALLS);

function sentBody() {
  const [, , , payload] = callGraphAPI.mock.calls.find(([, m]) => m !== 'GET');
  return (payload.message || payload).body;
}

describe.each(names)('%s', (name) => {
  const run = CALLS[name];

  test.each([
    ['text', '<b>literal</b>\nline'],
    ['html', 'no tags &amp; one entity'],
  ])('bodyFormat %s is used as given', async (bodyFormat, body) => {
    const result = await run({ body, bodyFormat });
    expect(result.isError).toBeUndefined();
    expect(sentBody()).toEqual({ contentType: bodyFormat, content: body });
    const text = result.content[0].text;
    expect(text).toMatch(new RegExp(`Body format\\W+${bodyFormat}\\n`, 'i'));
    expect(text).not.toContain('guessed');
  });

  test.each([
    ['html', '<u>Friday</u>'],
    ['text', 'if a<b then stop'],
    ['text', 'Mail <b@example.com>'],
  ])('left out, it guesses %s for %j and says so', async (format, body) => {
    const result = await run({ body });
    expect(sentBody()).toEqual({ contentType: format, content: body });
    expect(result.content[0].text).toMatch(
      new RegExp(`Body format\\W+${format} \\(guessed`, 'i')
    );
  });
});

describe('dry runs show the format', () => {
  test.each(['send-email', 'draft create'])('%s', async (name) => {
    const run = (args) => CALLS[name]({ ...args, dryRun: true });
    expect(
      (await run({ body: 'x', bodyFormat: 'html' })).content[0].text
    ).toContain('Content-Type: html\n');
    expect((await run({ body: '<b>x</b>' })).content[0].text).toMatch(
      /Content-Type: html \(guessed.*bodyFormat.*\)\n/
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('with the recipient check as well', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });
    for (const name of ['send-email', 'draft create']) {
      const result = await CALLS[name]({
        to: TO,
        body: 'x',
        checkRecipients: true,
        dryRun: true,
      });
      expect(result.content[0].text).toContain('Content-Type: text (guessed');
    }
  });

  test('a draft with no body has nothing to guess', async () => {
    const result = await CALLS['draft create']({ subject: 'x', dryRun: true });
    expect(result.content[0].text).toContain('Content-Type: text\n');
  });
});

describe('bodyFormat that would do nothing is refused before sign-in', () => {
  test.each([
    ['draft update', { subject: 'New' }],
    ['draft update', {}],
    ['draft reply', {}],
    ['draft reply-all', {}],
    ['draft forward', {}],
    ['draft reply', { comment: 'Thanks' }],
    ['draft reply-all', { comment: 'Thanks' }],
    ['draft forward', { comment: 'FYI' }],
  ])('%s with %j', async (name, args) => {
    const result = await CALLS[name]({ ...args, bodyFormat: 'text' });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('bodyFormat');
    expect(text).toContain('Next step:');
    // `body` can drop the quoted thread, so it isn't offered without saying so
    if (args.comment) expect(text).toContain('quoted original');
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('clearing a body with bodyFormat is allowed', async () => {
    const result = await CALLS['draft update']({
      body: '',
      bodyFormat: 'html',
    });
    expect(result.isError).toBeUndefined();
    expect(sentBody()).toEqual({ contentType: 'html', content: '' });
  });

  test('a comment on its own is sent as before', async () => {
    const result = await CALLS['draft reply']({ comment: 'a < b' });
    const [, , , payload] = callGraphAPI.mock.calls[0];
    expect(payload).toEqual({ comment: 'a < b' });
    expect(result.content[0].text).not.toMatch(/Body format/i);
  });
});
