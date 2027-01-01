/**
 * `bodyFormat` on send-email and draft (#404): the chosen format is sent, the
 * guess when it is left out is fixed, and both are visible to the caller.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const config = require('../../config');
const handleSendEmail = require('../../email/send');
const handleDraft = require('../../email/draft');

const TO = 'ann@example.com';
const DRAFT = {
  id: 'd-1',
  isDraft: true,
  body: { contentType: 'text', content: '' },
  subject: 'Hi',
  toRecipients: [{ emailAddress: { address: TO } }],
};

beforeEach(() => {
  callGraphAPI.mockReset().mockResolvedValue(DRAFT);
  ensureAuthenticated.mockReset().mockResolvedValue('test_token');
  jest.spyOn(console, 'error').mockImplementation();
});
const { SHARED_MAILBOX_MODE } = config;
afterEach(() => {
  console.error.mockRestore();
  config.SHARED_MAILBOX_MODE = SHARED_MAILBOX_MODE;
});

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
  ])('%s with %j', async (name, args) => {
    const result = await CALLS[name]({ ...args, bodyFormat: 'text' });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('bodyFormat applies only to body');
    expect(text).not.toContain('undefined');
    expect(text).toContain('Next step:');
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
});

// Graph reads a comment as HTML whatever it holds: line breaks went missing,
// and so did anything in angle brackets that isn't a tag (#493)
describe.each(['draft reply', 'draft reply-all', 'draft forward'])(
  'the comment of %s',
  (name) => {
    test.each([
      [
        'one\n\ntwo <your name> 1 < 2 & 3',
        undefined,
        'one<br><br>two &lt;your name&gt; 1 &lt; 2 &amp; 3',
        'text (guessed',
      ],
      ['<b>x</b><br>y', undefined, '<b>x</b><br>y', 'html (guessed'],
      ['<b>x</b>\ny', 'text', '&lt;b&gt;x&lt;/b&gt;<br>y', 'text\n'],
      ['Tom &amp; Jerry', 'html', 'Tom &amp; Jerry', 'html\n'],
    ])('%j with bodyFormat %s', async (comment, bodyFormat, sent, label) => {
      for (const sharedMailbox of [undefined, 'team@example.com']) {
        config.SHARED_MAILBOX_MODE = sharedMailbox ? 'send' : 'off';
        callGraphAPI.mockClear();
        const result = await CALLS[name]({
          comment,
          sharedMailbox,
          ...(bodyFormat && { bodyFormat }),
        });
        expect(result.isError).toBeUndefined();
        const payload = callGraphAPI.mock.calls[0][3];
        expect(payload.comment).toBe(sent);
        // Graph refuses a comment next to message.body
        expect(payload.message?.body).toBeUndefined();
        expect(payload.message?.from?.emailAddress.address).toBe(sharedMailbox);
        expect(result.content[0].text).toContain(`**Body format**: ${label}`);
      }
    });
  }
);
