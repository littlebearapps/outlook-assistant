/**
 * draft action=update: nothing to change is refused, an empty string clears
 * a recipient list (#511), and a new body keeps the quoted thread of a reply
 * or forward draft (#507).
 */
jest.setTimeout(60_000);

const { expectLinear } = require('../helpers/linear-time');

jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
}));
jest.mock('../../auth');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const config = require('../../config');

const dispatch = createRequestHandler(TOOLS);
const TEAM = 'team@example.com';
const person = (address) => ({ emailAddress: { name: address, address } });

/** A conversation index: 22 bytes for a new message, 5 more per reply. */
const conversationIndex = (replies) =>
  Buffer.alloc(22 + 5 * replies, 1).toString('base64');

let stored;
const { SHARED_MAILBOX_MODE } = config;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockReset().mockResolvedValue('token');
  stored = {
    id: 'd-1',
    '@odata.etag': 'W/"v0"',
    isDraft: true,
    subject: 'Plans',
    toRecipients: [person('ann@example.com')],
    ccRecipients: [person('ben@example.com')],
    bccRecipients: [person('cat@example.com')],
    conversationIndex: conversationIndex(0),
    body: { contentType: 'html', content: '' },
  };
  callGraphAPI.mockReset().mockImplementation(async (_t, method, _p, data) => {
    if (method === 'PATCH') stored = { ...stored, ...data };
    return stored;
  });
});
afterEach(() => {
  console.error.mockRestore();
  config.SHARED_MAILBOX_MODE = SHARED_MAILBOX_MODE;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
});

/** Through the dispatcher, so anything it drops is really dropped. */
async function update(args) {
  const result = await dispatch({
    method: 'tools/call',
    params: {
      name: 'draft',
      arguments: { action: 'update', id: 'd-1', ...args },
    },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}
const patches = () =>
  callGraphAPI.mock.calls
    .filter(([, method]) => method !== 'GET')
    .map(([, method, , data]) => [method, data]);

describe('nothing to change (#511)', () => {
  test.each([
    {},
    { to: null, cc: null, subject: null, body: null },
    { cc: 0, subject: false },
    { comment: '', checkRecipients: false, replaceThread: false },
  ])('%j is refused with no request', async (args) => {
    const { isError, text } = await update(args);
    expect(isError).toBe(true);
    expect(text).toMatch(/nothing to change/i);
    expect(text).toContain('Next step:');
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('sharedMailbox alone sets From', async () => {
    config.SHARED_MAILBOX_MODE = 'send';
    const { isError } = await update({ sharedMailbox: TEAM });
    expect(isError).toBeUndefined();
    expect(patches()).toEqual([
      ['PATCH', { from: { emailAddress: { address: TEAM } } }],
    ]);
  });
});

describe('clearing recipients (#511)', () => {
  test.each([
    ['to', 'toRecipients', 'To'],
    ['cc', 'ccRecipients', 'Cc'],
    ['bcc', 'bccRecipients', 'Bcc'],
  ])('an empty %s clears only that list', async (field, graphField, label) => {
    for (const blank of ['', '  ']) {
      callGraphAPI.mockClear();
      const { isError, text } = await update({ [field]: blank });
      expect(isError).toBeUndefined();
      expect(patches()).toEqual([['PATCH', { [graphField]: [] }]]);
      expect(text).toContain(`**${label}**: none (cleared)`);
    }
  });

  test('null keeps the list', async () => {
    await update({ subject: 'New', cc: null });
    expect(patches()).toEqual([['PATCH', { subject: 'New' }]]);
  });

  test("the send refusal's advice works: clear the list, then send", async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
    stored.ccRecipients = [person('eve@outside.test')];
    const send = () =>
      dispatch({
        method: 'tools/call',
        params: { name: 'draft', arguments: { action: 'send', id: 'd-1' } },
        id: 1,
      });
    const refused = (await send()).content[0].text;
    expect(refused).toContain('eve@outside.test');
    expect(refused).toMatch(/draft action=update.*empty string/);
    expect((await update({ cc: '' })).isError).toBeUndefined();
    expect((await send()).content[0].text).toContain('Draft sent');
  });
});

const HEAD =
  '<html><head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>';
const THREAD =
  '<hr tabindex="-1" style="display:inline-block; width:98%">\r\n' +
  '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Ann<br><b>Subject:</b> Plans</div>\r\n' +
  '<div><p>Original <b>text</b></p><div id="x_divRplyFwdMsg">older</div></div>' +
  '</body></html>';
const replyBody = (above) => ({
  contentType: 'html',
  content: `${HEAD}${above}${THREAD}`,
});
const OLDER_TEXT = `${'_'.repeat(32)}\nFrom: Pat\nSent: Friday\nSubject: Plans\nOlder`;

describe('a new body on a reply or forward draft (#507)', () => {
  beforeEach(() => {
    stored.conversationIndex = conversationIndex(1);
    stored.body = replyBody('<div>Old text</div>');
  });

  test.each([
    ['text', 'a < b\n& <c>', 'a &lt; b<br>&amp; &lt;c&gt;'],
    ['html', '<p>New <b>text</b></p>', '<p>New <b>text</b></p>'],
    ['html', '<p>One<p>Two', '<p>One<p>Two'],
    ['text', '', ''],
  ])('%s %j goes above the thread', async (bodyFormat, body, html) => {
    const { isError, text } = await update({ body, bodyFormat });
    expect(isError).toBeUndefined();
    expect(patches()).toEqual([
      [
        'PATCH',
        {
          body: {
            contentType: 'html',
            content: `${HEAD}<div>${html}</div>${THREAD}`,
          },
        },
      ],
    ]);
    expect(text).toMatch(/\*\*Quoted thread\*\*: kept/);
  });

  test('a second update replaces the first one and still keeps the thread', async () => {
    await update({ body: 'One' });
    await update({ body: 'Two' });
    expect(stored.body.content).toBe(`${HEAD}<div>Two</div>${THREAD}`);
  });

  test('a thread changed since it was read is not written back', async () => {
    stored['@odata.etag'] = 'W/"v1"';
    const answer = callGraphAPI.getMockImplementation();
    callGraphAPI.mockImplementation(async (...args) => {
      if (args[1] !== 'PATCH') return answer(...args);
      throw Object.assign(new Error('API call failed with status 412: {}'), {
        status: 412,
      });
    });
    const { isError, text } = await update({ body: 'New' });
    const patch = callGraphAPI.mock.calls.find(([, m]) => m === 'PATCH');
    expect(patch[5]).toEqual({ 'If-Match': 'W/"v1"' });
    expect(isError).toBe(true);
    expect(text).toMatch(/changed somewhere else.*nothing was changed/);
  });

  test('a kept thread is not written without a version', async () => {
    delete stored['@odata.etag'];
    const { isError, text } = await update({ body: 'New' });
    expect(isError).toBe(true);
    expect(text).toMatch(/gave no version.*Nothing was changed/);
    expect(patches()).toEqual([]);
  });

  test('an update that sends nothing back needs no version', async () => {
    stored['@odata.etag'] = 'W/"v1"';
    await update({ body: 'New', replaceThread: true });
    const patch = callGraphAPI.mock.calls.find(([, m]) => m === 'PATCH');
    expect(patch[5]).toBeUndefined();
  });

  test('a body tag with ">" in an attribute is read whole', async () => {
    const head = HEAD.replace('<body>', '<body title="a>b">');
    stored.body = { contentType: 'html', content: `${head}Old${THREAD}` };
    await update({ body: 'New' });
    expect(stored.body.content).toBe(`${head}<div>New</div>${THREAD}`);
  });

  test('a body tag that holds a marker in an attribute is refused', async () => {
    const head = HEAD.replace(
      '<body>',
      `<body title='x <div id="divRplyFwdMsg"> y'>`
    );
    stored.body = { contentType: 'html', content: `${head}Old${THREAD}` };
    expect((await update({ body: 'New' })).isError).toBe(true);
    expect(patches()).toEqual([]);
  });

  test('the draft is read once, with its body', async () => {
    await update({ body: 'x' });
    const gets = callGraphAPI.mock.calls.filter(([, m]) => m === 'GET');
    expect(gets).toHaveLength(1);
    expect(gets[0][4].$select.split(',')).toEqual(
      expect.arrayContaining(['isDraft', 'body', 'conversationIndex'])
    );
  });

  test('replaceThread: true replaces everything, as asked', async () => {
    const { text } = await update({ body: 'New', replaceThread: true });
    expect(patches()).toEqual([
      ['PATCH', { body: { contentType: 'text', content: 'New' } }],
    ]);
    expect(text).toMatch(/\*\*Quoted thread\*\*: not kept/);
  });

  test('other fields leave the body alone', async () => {
    await update({ subject: 'New' });
    expect(patches()).toEqual([['PATCH', { subject: 'New' }]]);
  });

  // Each would swallow, hide or restyle the thread, or end its own container
  test.each([
    ['an unclosed element', '<div style="display:none">x'],
    ['an unclosed format', '<p><b>x</p>'],
    ['a stray end tag', 'x</div>'],
    ['crossed tags', '<div><b>x</div></b>'],
    ['an open comment', 'x <!-- y'],
    ['a comment that ends early', '<!--><div>-->'],
    ['a comment that ends oddly', '<!-- --!><div> -->'],
    ['a comment inside an attribute', '<a title="<!--">x</a><div title="-->">'],
    ['an unclosed quote', '<a href="x>y</a>'],
    ['a self-closed div', '<div/>x'],
    ['raw text', '<textarea>x</textarea>'],
    ['a style sheet', '<style>div{display:none}</style>x'],
    ['a plaintext element', '<plaintext>'],
    ['a whole document', '<html><body><p>x</p></body></html>'],
    ['a processing instruction', '<?x >'],
    ['a bogus end tag', '</ div>'],
    ['a second reply marker', '<div id="divRplyFwdMsg">x</div>'],
  ])('%s is refused and changes nothing', async (_what, body) => {
    const { isError, text } = await update({ body, bodyFormat: 'html' });
    expect(isError).toBe(true);
    expect(patches()).toEqual([]);
    expect(text).toMatch(/quoted thread/);
    expect(text).toContain('replaceThread');
    expect(text).toContain('Next step:');
  });

  test.each([
    'a < b, 1 <2',
    '<ul><li>One<li>Two</ul>',
    '<table><tr><td>x<td>y</table>',
    "<a href='https://x.com/?a=1>2'>x</a><br/><hr>",
    '<!-- note --><p style="color: red">x</p>',
    '<P>x</p>',
  ])('%s is accepted', async (body) => {
    const { isError } = await update({ body, bodyFormat: 'html' });
    expect(isError).toBeUndefined();
    expect(stored.body.content).toBe(`${HEAD}<div>${body}</div>${THREAD}`);
  });

  test.each([
    [
      'no marker, but a mail header',
      `${HEAD}<p>Hi</p><b>Von:</b> Ann<br><b>An:</b> Ben<br><b>Betreff:</b> Plans<p>Newest</p></body></html>`,
    ],
    [
      'no marker, but parts renamed by Exchange',
      `${HEAD}<p>Hi</p><div class="x_WordSection1">Newest</div></body></html>`,
    ],
    [
      'a marker that is only in the older mail',
      `${HEAD}<p>Hi</p><div style="border:none;border-top:solid #E1E1E1 1.0pt"><b>From:</b> Ann</div><p>Original</p>${THREAD}`,
    ],
    [
      'a Thunderbird forward of an older reply',
      `${HEAD}<p>Hi</p><div class="moz-forward-container">-------- Weitergeleitete Nachricht --------<br>Newest mail</div>${THREAD}`,
    ],
    [
      'a Gmail reply to an older reply',
      `${HEAD}<p>Hi</p><div class="gmail_attr">Le lun. 3 mars, Ann a \u00e9crit :</div><p>Newest mail</p>${THREAD}`,
    ],
    [
      'an unlabelled quote, introduced by its sender',
      `${HEAD}<p>Hi</p><p>Le lun. 3 mars, Ann &lt;ann@example.com&gt; a \u00e9crit :</p><p>Newest mail</p>${THREAD}`,
    ],
    [
      'an unlabelled quote with a header block',
      `${HEAD}<p>Hi</p><p>Von: Ann &lt;ann@example.com&gt;<br>An: Ben<br>Betreff: Plans</p><p>Newest mail</p>${THREAD}`,
    ],
    ['a marker inside another element', `${HEAD}<div><p>Hi</p>${THREAD}`],
  ])('%s: refused unless told to replace it', async (_what, content) => {
    stored.body = { contentType: 'html', content };
    const { isError, text } = await update({ body: 'New' });
    expect(isError).toBe(true);
    expect(patches()).toEqual([]);
    expect(text).toMatch(/quoted thread/);
    expect(text).toContain('replaceThread: true');
    expect(
      (await update({ body: 'New', replaceThread: true })).isError
    ).toBeUndefined();
  });

  test("a block quote of the user's own is not taken for the thread", async () => {
    const body = '<p>As you said:</p><blockquote>text</blockquote>';
    await update({ body, bodyFormat: 'html' });
    const { isError, text } = await update({ body: 'Two' });
    expect(isError).toBeUndefined();
    expect(stored.body.content).toBe(`${HEAD}<div>Two</div>${THREAD}`);
    expect(text).toMatch(/everything above it was replaced/);
  });

  test('a signature with an address is not taken for a quote', async () => {
    stored.body = replyBody(
      '<p>Hi Ann,</p><p>Kind regards<br>Ben<br>Phone: 123<br>Email: <a href="mailto:ben@example.com">ben@example.com</a></p>'
    );
    expect((await update({ body: 'Two' })).isError).toBeUndefined();
  });

  describe('a quote without a sender address (#576)', () => {
    const older = '<hr><div id="divRplyFwdMsg">Older</div>';
    const quote =
      '<p>On Monday, Sam wrote:</p><blockquote>Original</blockquote>';
    const signature = '<b>Phone:</b> 123<br><strong>Office</strong>: Perth';

    async function refused(content, contentType = 'html') {
      stored.body = { contentType, content };
      const { isError, text } = await update({ body: 'New' });
      expect(text).not.toMatch(/Quoted thread\*\*: kept/);
      expect(patches()).toEqual([]);
      expect(isError).toBe(true);
      expect(text).toMatch(/quoted thread.*Nothing was changed/);
      expect(text).toContain('replaceThread: true');
    }

    const introduced = (line) =>
      `<p>${line}</p><blockquote>Clause</blockquote>`;

    test.each([
      'As you said:',
      'Here is the clause you asked about:',
      'From our contract:',
      'I said at the\nmeeting:',
      'As we said:',
      'As I said:',
      'As you\nsaid:',
      'You mentioned:',
      'Here’s the clause:',
      'Here&rsquo;s what I meant:',
      'Here it is:',
      'See below:',
      'I mentioned:',
      'We asked:',
      'You suggested:',
      'Below is my two-step plan:',
      'From your team’s handbook:',
      'Regarding our meeting:',
      'Below are our terms:',
      'About my booking:',
      'Here&#160;is our wording:',
    ])('the writer’s own introduction stays editable: %s', async (line) => {
      for (const thread of ['', older]) {
        stored.body = {
          contentType: 'html',
          content: introduced(line) + thread,
        };
        const { isError } = await update({ body: 'New' });
        expect(isError).toBeUndefined();
        expect(stored.body.content).toBe(
          thread ? `<div>New</div>${thread}` : 'New'
        );
      }
    });

    const parts = [
      quote,
      introduced('Sam said:'),
      ...[
        'Sam skrev i går:',
        'Sam Lee (US) schrieb:',
        'El lunes, Sam me escribió:',
        'Sam i Anna napisali:',
        'About You GmbH schrieb:',
        'My Nguyen skrev:',
        'On Monday, Sam replied to us:',
        'Sam from our team said on Monday:',
        'This Müller schrieb:',
        'From our team, Sam said:',
        'From our team, Sam says:',
        'Regarding the meeting, Sam replied:',
        'About the order, Sam stated:',
        'Here is what Sam told us:',
        'As you said, Sam added:',
        'From our team, Sam asks:',
        'Here is what Sam wrote:',
        'As you said on ٢ May:',
        'Sam mentioned\nthis:',
        'Sam asked\nAs you said:',
        'From our team, Sam\nsaid:',
        'The FOLLOWING:',
        'What I meant:',
        'Regarding this clause:',
        'These are the terms:',
        'This is the clause:',
        'From the desk of Sam Lee:',
        'From the Support Team:',
        'The following was posted by Sam:',
        'This is a message from Sam:',
        'About the release, Sam posted:',
        'From our list, Sam forwarded:',
        'As you know, Sam emailed:',
        'From my colleague Sam schrieb am Montag:',
        'From this contract:',
        'About this booking:',
        'As you know sam emailed:',
        'From our list sam forwarded:',
        'From our team sam posted:',
        'Here is what sam writes:',
        'Here is what sam mentions:',
        'Here is what sam suggests:',
        'Here is what sam sends:',
        'Here is what sam wrote:',
        'Here is what sam said:',
        'Here is my Clause:',
        'Here’s, the clause:',
        'From our-team handbook:',
        'Here’s1 the clause:',
        'HERE’s the clause:',
        'As you know, my plan:',
        'From our contract page 1:',
        'Note:',
      ].map(introduced),
      introduced('You wrote:'),
      introduced('She WRITES about:'),
      introduced('On 3 May you said:'),
      introduced('Young said:'),
      introduced('李明写道：'),
      introduced('From our contract:') + quote,
      '<br>On Monday, Sam wrote:<br>&gt; Original',
      '<p>李明写道：</p> &nbsp;<div><blockquote>原文</blockquote></div>',
      '<p>Sam wrote:</p><br>\n<span>&nbsp;</span><blockquote>Hi</blockquote>',
      '<br/> &nbsp;<span><font>&#62; Original</font></span>',
      '<DIV> <span title="a>b">&#x3e; Original</span></DIV>',
      '<p>Sam</p>&nbsp;> Original',
      '<br> &nbsp;<font>&gt; Original</font>',
      '<ul><li>&gt; Original</li></ul>',
      '\n  <font>&GT; Original</font>',
      '\n > Original',
      '<table><tr><td>Sam said:</td><td><blockquote>Hi</blockquote></td></tr></table>',
      '<table><tr><td>Size<br>&gt; Original</td></tr></table>',
      '<p>On Monday, Ann wrote:</p><table><tr><td>\n&gt; Original</td></tr></table>',
      '<p>Ann wrote:</p><table><tr><td>1</td><td>&gt; Original</td></tr></table>',
      '<p>Ann wrote:</p><table><tr><td>1</td><td><blockquote>Original</blockquote></td></tr></table>',
      '<table><tr><th><br>&gt; Original</th></tr></table>',
      '<table><tr><td><p>Size</p><p>&gt; Original</p></td></tr></table>',
      '<table><tr><td>Size\n&gt; Original</td></tr></table>',
      ...[
        '&#0160;',
        '&#x00a0;',
        '&#160;',
        '&#xa0;',
        '&#XA0;',
        '\u00a0',
      ].flatMap((space) => [
        `<br>${space}&gt; Original`,
        `<p>Sam wrote:</p><span>${space}</span><blockquote>Hi</blockquote>`,
      ]),
    ];

    test.each(parts)('without a marker: %s', async (part) => {
      await refused(`Old${part}`);
    });

    test.each(parts)('above an older marker: %s', async (part) => {
      // The marker alone is enough to check for a newer quote.
      stored.conversationIndex = conversationIndex(0);
      await refused(`Old${part}${older}`);
    });

    test.each([
      '<table><tr><td>&gt; 5 MB</td><td>ok</td></tr></table>',
      '<table><tr><td>Size</td><td><span>&gt;</span> 5 MB</td></tr></table>',
      '<table><tr><th>&#62; 5 MB</th></tr></table>',
      '<table><tr><th><div>&gt; Original</div></th></tr></table>',
      '<table><tr><td><p class="MsoNormal">&gt; 5 MB</p></td></tr></table>',
      '<table><tr><td><div>&gt; 5</div></td></tr></table>',
      '<table><tr><td>\n&gt; 5 MB</td></tr></table>',
      '<table><tr><td>\n  > 5 MB</td></tr></table>',
      '<p>Size:</p><table><tr><td>&gt; 5 MB</td></tr></table>',
      '<p>Emails sent:</p><table><tr><td>&gt; 100</td></tr></table>',
      '<table><tr><td>Emails sent:</td><td>&gt; 100</td></tr></table>',
      '<table><tr><td>Emails sent:</td><td>10</td></tr><tr><td>Size</td><td>&gt; 5 MB</td></tr></table>',
      '<p>Ann wrote:</p><table><tr><td>Hi</td></tr></table><p>Mine</p><table><tr><td>&gt; 5 MB</td></tr></table>',
      '<table><tr><td> &nbsp;<div><p>\n &#0160;&gt; 5</p></div></td></tr></table>',
    ])('a comparison in a table stays editable: %s', async (part) => {
      for (const thread of ['', older]) {
        stored.body = { contentType: 'html', content: part + thread };
        const { isError } = await update({ body: 'New' });
        expect(isError).toBeUndefined();
        expect(stored.body.content).toBe(
          thread ? `<div>New</div>${thread}` : 'New'
        );
      }
    });

    test.each([
      '<hr><b>From:</b> Sam<br><b>Subject:</b> Reply<p>Newest</p>',
      '<HR/><strong>Von</strong>: Sam<br><b>Betreff</b>: Antwort',
      '<hr><strong>姓名：</strong>李明<br><strong>主题</strong>：回复',
      '<hr><b><span lang=EN-US>From:</span></b> Sam<br><b><span>Subject:</span></b> Reply',
      '<hr><b><font size=2>From:</font></b> Sam<br><strong><font>Subject</font></strong>: Reply',
      '<hr><b><span><font>From:</font></span></b> Sam<br><b><em>Subject:</em></b> Reply',
      `<hr>${signature}`,
    ])('two bold labels after a rule: %s', async (part) => {
      await refused(`Old${part}${older}`);
    });

    test.each([
      signature,
      '<hr><b>Phone:</b> 123',
      '<b><span>Office:</span></b> Perth<hr><b><font>Phone:</font></b> 123',
      '<br>-> next<p>=> yes</p><div>a > b</div><br>→',
      '<br>Compare <span>&gt;</span> 5',
      '<p>Notes:</p>My favourite line<blockquote>text</blockquote>',
      '<p>As you said:</p><blockquote>text</blockquote>',
    ])('keeps the whole thread below %s', async (part) => {
      stored.body.content = `Old${part}${older}`;
      const { isError, text } = await update({ body: 'New' });
      expect(isError).toBeUndefined();
      expect(stored.body.content).toBe(`<div>New</div>${older}`);
      expect(text).toMatch(/Quoted thread\*\*: kept/);
    });

    test('a deliberate replacement still works', async () => {
      stored.body.content = `Old${quote}${older}`;
      const { text } = await update({ body: 'New', replaceThread: true });
      expect(stored.body.content).toBe('New');
      expect(text).toMatch(/Quoted thread\*\*: not kept/);
    });

    test('a new message without a thread skips the reply checks', async () => {
      stored.conversationIndex = conversationIndex(0);
      stored.body.content = quote;
      expect((await update({ body: 'New' })).isError).toBeUndefined();
    });

    test('direct address also works on a reply without a marker', async () => {
      stored.body.content =
        '<p>As you said:</p><blockquote>Good things take time</blockquote>';
      expect((await update({ body: 'New' })).isError).toBeUndefined();
    });

    test.each([
      'Old\nOn Monday, Sam wrote:\nOriginal',
      'Old\nOn Monday, Sam wrote:\n> Original',
      `Old\nOn Monday, Sam wrote:\nOriginal\n${OLDER_TEXT}`,
    ])('plain text: %j', async (content) => {
      await refused(content, 'text');
    });

    test('an ordinary plain-text introduction is still editable', async () => {
      stored.body = {
        contentType: 'text',
        content: 'Old\nNext steps:\nCall Sam',
      };
      expect((await update({ body: 'New' })).isError).toBeUndefined();
    });
  });

  test('a forward draft keeps its thread too', async () => {
    stored.subject = 'FW: Plans';
    stored.toRecipients = [];
    stored.body = replyBody('');
    const { text } = await update({ body: 'FYI' });
    expect(stored.body.content).toBe(`${HEAD}<div>FYI</div>${THREAD}`);
    expect(text).toMatch(/\*\*Quoted thread\*\*: kept/);
  });

  // Received HTML is in the draft, so its sender chooses it
  test.each([
    [
      'ids in an attribute',
      4e4,
      (n) => `<div title="${' id=divRplyFwdMsg'.repeat(n)}`,
    ],
    ['unclosed divs', 1e5, (n) => '<div '.repeat(n)],
    ['spaces after an id', 5e5, (n) => `<div id${' '.repeat(n)}`],
    ['rules', 5e3, (n) => `<hr>${' '.repeat(100)}`.repeat(n)],
    ['addresses', 1e5, (n) => 'a@b '.repeat(n)],
    ['at signs', 5e5, (n) => '@'.repeat(n)],
    ['headers', 5e4, (n) => 'a: b\r\n'.repeat(n)],
    ['underscores', 5e5, (n) => '_'.repeat(n)],
    ['bold', 5e4, (n) => '<b>a:'.repeat(n)],
    ['body tags', 7e4, (n) => '<body "'.repeat(n)],
    ['short openings', 19_000, (n) => '<'.repeat(n)],
    ['short styles', 2500, (n) => '<style>'.repeat(n)],
    ['colons', 1e5, (n) => 'a: '.repeat(n)],
    ['breaks', 1e5, (n) => '<br>'.repeat(n)],
    ['indented breaks', 5e4, (n) => '<br>&nbsp;'.repeat(n)],
    ['paragraphs after colons', 1e5, (n) => ':<p>'.repeat(n)],
    ['rules before bold', 7e4, (n) => '<hr><b>'.repeat(n)],
    ['rules before nested labels', 4e4, (n) => '<hr><b><span>'.repeat(n)],
    [
      'long introductions',
      8e4,
      (n) => `<p>${'young '.repeat(n)}us:</p><blockquote>x</blockquote>`,
    ],
    [
      'many quotes',
      1e4,
      (n) => '<p>From our contract:</p><blockquote>x</blockquote>'.repeat(n),
    ],
    ['unclosed openings', 5e5, (n) => '<'.repeat(n)],
    ['indented lines', 25_000, (n) => '\n &nbsp;<span></span>'.repeat(n)],
    ['attributions', 25_000, (n) => 'On Monday, Sam wrote'.repeat(n), 'text'],
    ['direct addresses', 4e4, (n) => 'As you said:\n'.repeat(n)],
    ['line separators', 1e5, (n) => '\u2028'.repeat(n)],
    ['unfinished labels', 2e4, (n) => '<hr><strong>From</strong> '.repeat(n)],
    [
      'wrapped introduction',
      5e4,
      (n) =>
        `From our ${'you said\n'.repeat(n)}Sam replied:<blockquote>x</blockquote>`,
    ],
    [
      'long gap before a verb',
      7e4,
      (n) => `As you${'&#XA0;'.repeat(n)}said:<blockquote>x</blockquote>`,
    ],
    [
      'lower-case words before a capital',
      4e4,
      (n) =>
        `Here is ${'you&rsquo;re '.repeat(n)}Sam:<blockquote>x</blockquote>`,
    ],
    [
      'zero-padded spaces',
      2e5,
      (n) => `<td>&#${'0'.repeat(n)}160;&#x${'0'.repeat(n)}a1;&gt; 5</td>`,
    ],
    ['wrapped cells', 2e4, (n) => '<td>\n<p>&gt; 5</p></td>'.repeat(n)],
    ['many cells', 3e4, (n) => '<td>&gt; 5</td>'.repeat(n)],
    [
      'many wrapped spaces',
      1e5,
      (n) => `As you${' \n '.repeat(n)}said:<blockquote>x</blockquote>`,
    ],
  ])(
    'hostile %s are searched quickly',
    async (_what, size, make, type = 'html') => {
      const bodies =
        type === 'text'
          ? [(part) => part, (part) => `${part}\n${OLDER_TEXT}`]
          : [
              (part) => `${HEAD}${part}<">`,
              (part) => `${HEAD}<p>${part}</p>${THREAD}`,
            ];
      for (const wrap of bodies) {
        await expectLinear(
          (n) => wrap(make(n)),
          size,
          (content) => {
            stored.body = { contentType: type, content };
            return update({ body: 'New' });
          }
        );
      }
    }
  );

  test.each([
    'Old\r\n\r\nFrom: Ann\r\nSent: Monday\r\nSubject: Plans\r\n\r\nHi',
    'Old\r\n\r\nLe lun. 3 mars, Ann a \u00e9crit :\r\n> Hi',
    'Old\r\n\r\nLe lun. 3 mars, Ann <ann@example.com> a \u00e9crit :\r\nHi',
  ])('plain text with an unmarked quote is refused: %j', async (content) => {
    stored.body = { contentType: 'text', content };
    expect((await update({ body: 'New' })).isError).toBe(true);
    expect(patches()).toEqual([]);
  });

  // What Exchange stores for a reply created with `body`: no quote at all
  test('a reply that holds only your own text can be rewritten', async () => {
    stored.body = { contentType: 'text', content: 'Hi Ann,\r\nyes: Monday.' };
    const { text } = await update({ body: 'New' });
    expect(patches()).toEqual([
      ['PATCH', { body: { contentType: 'text', content: 'New' } }],
    ]);
    expect(text).toMatch(/no quoted thread was found/);
  });

  // Both layouts below are what Exchange made in a live test (Dec 2026)
  describe('to a plain-text message', () => {
    const PLAIN_HEAD =
      '<html><head><meta name="Generator" content="Microsoft Exchange Server"></head><body><div>';
    const PLAIN_THREAD =
      '<hr tabindex="-1" style="display:inline-block; width:98%"><div id="x_divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif"><b>From:</b> Ann &lt;ann@example.com&gt;<br><b>Subject:</b> Plans</font><div>&nbsp;</div></div></div>' +
      '<font size="2"><span style="font-size:11pt"><div class="PlainText">Original<br></div></span></font></body></html>';
    const TEXT_THREAD = `${'_'.repeat(32)}\r\nFrom: Ann <ann@example.com>\r\nSent: Monday\r\nTo: Ben\r\nSubject: Plans\r\n\r\nOriginal\r\n`;

    test('with a comment (HTML): the thread is kept, again and again', async () => {
      const html = (above) => `${PLAIN_HEAD}${above}${PLAIN_THREAD}`;
      stored.body = { contentType: 'html', content: html('Old text') };
      for (const body of ['One', 'Two']) {
        const { isError, text } = await update({ body });
        expect(isError).toBeUndefined();
        expect(stored.body.content).toBe(html(`<div>${body}</div>`));
        expect(text).toMatch(/\*\*Quoted thread\*\*: kept/);
      }
    });

    test('a quote above it is refused, even if the index says new message', async () => {
      const content = `${PLAIN_HEAD}<p>Ann wrote:</p><table><tr><td>&gt; Newer</td></tr></table>${PLAIN_THREAD}`;
      stored.body = { contentType: 'html', content };
      for (const replies of [0, 1]) {
        stored.conversationIndex = conversationIndex(replies);
        expect((await update({ body: 'New' })).isError).toBe(true);
        expect(stored.body.content).toBe(content);
      }
    });

    test('an x_ marker anywhere else is an older thread, and refused', async () => {
      stored.body = {
        contentType: 'html',
        content: `${PLAIN_HEAD}Old${PLAIN_THREAD.replace('"PlainText"', '"x_y"')}`,
      };
      expect((await update({ body: 'New' })).isError).toBe(true);
    });

    test('without one (plain text): the thread is kept, again and again', async () => {
      stored.body = { contentType: 'text', content: `\r\n${TEXT_THREAD}` };
      for (const body of ['One', 'Two\nlines']) {
        const { isError, text } = await update({ body });
        expect(isError).toBeUndefined();
        expect(stored.body).toEqual({
          contentType: 'text',
          content: `${body}\r\n\r\n${TEXT_THREAD}`,
        });
        expect(text).toMatch(/\*\*Quoted thread\*\*: kept/);
      }
    });

    test('HTML does not fit a plain-text draft', async () => {
      stored.body = { contentType: 'text', content: `\r\n${TEXT_THREAD}` };
      const { isError, text } = await update({ body: '<p>New</p>' });
      expect(isError).toBe(true);
      expect(text).toMatch(/plain text.*bodyFormat=text/s);
      expect(patches()).toEqual([]);
    });
  });

  test('a refusal uses no session slot', async () => {
    process.env.OUTLOOK_MAX_DRAFT_PER_SESSION = '1';
    try {
      await update({ body: '<div>', bodyFormat: 'html' });
      expect((await update({ subject: 'S' })).isError).toBeUndefined();
    } finally {
      delete process.env.OUTLOOK_MAX_DRAFT_PER_SESSION;
    }
  });
});

describe('a new body on an ordinary draft (#507)', () => {
  const plainPatch = [
    ['PATCH', { body: { contentType: 'text', content: 'New' } }],
  ];

  test('replaces the old one and says so', async () => {
    stored.body = { contentType: 'html', content: `${HEAD}<p>Old</p></body>` };
    const { text } = await update({ body: 'New' });
    expect(patches()).toEqual(plainPatch);
    expect(text).toMatch(/\*\*Old body\*\*: replaced.*no quoted thread/);
  });

  test('a block quote alone does not make it a reply', async () => {
    stored.body = {
      contentType: 'html',
      content: `${HEAD}<p>x</p><blockquote>quoted</blockquote></body>`,
    };
    expect((await update({ body: 'New' })).isError).toBeUndefined();
    expect(patches()).toEqual(plainPatch);
  });

  test.each([
    `${HEAD}<style>p{margin:0}</style><div>&nbsp;<br></div></body></html>`,
    '<html><head><title>x</title></head><body>\r\n</body></html>',
  ])('a body with nothing to see counts as empty: %#', async (content) => {
    stored.body = { contentType: 'html', content };
    const { text } = await update({ body: 'New' });
    expect(patches()).toEqual(plainPatch);
    expect(text).not.toContain('Old body');
  });

  test('an empty draft has nothing to say', async () => {
    const { text } = await update({ body: 'New' });
    expect(patches()).toEqual(plainPatch);
    expect(text).not.toContain('Old body');
  });

  test.each([
    ['html', '<p>x</p><blockquote type="cite">quoted</blockquote>'],
    ['text', 'x\n\n-----Original Message-----\nFrom: Ann'],
    ['text', `x\r\n\r\n${'_'.repeat(32)}\r\nFrom: Ann`],
  ])('one that quotes mail (%s) is refused', async (contentType, content) => {
    stored.body = { contentType, content };
    delete stored.conversationIndex;
    expect((await update({ body: 'New' })).isError).toBe(true);
    expect(patches()).toEqual([]);
  });
});

describe('incomplete Graph answers (#573)', () => {
  test.each([
    undefined,
    null,
    { contentType: 'text' },
    { contentType: 'html', content: 0 },
    { contentType: 'rtf', content: 'Old' },
    { content: '' },
  ])('cannot check the old body %j', async (body) => {
    stored.body = body;
    stored.conversationIndex = conversationIndex(1);
    const result = await update({ body: 'New' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/body.*Nothing was changed/);
    expect(result.text).toMatch(
      /Next step: .*ask the user.*replaceThread: true/
    );
    expect(patches()).toEqual([]);
    expect(
      (await update({ body: 'New', replaceThread: true })).isError
    ).toBeUndefined();
    expect(stored.body.content).toBe('New');
  });

  test.each(['TeXt', 'HTML'])(
    'without an index, check reply signs in %s',
    async (contentType) => {
      delete stored.conversationIndex;
      stored.body = { contentType, content: '> Original' };
      expect((await update({ body: 'New' })).isError).toBe(true);
      expect(patches()).toEqual([]);
      stored.body.content = 'Old';
      expect((await update({ body: 'New' })).isError).toBeUndefined();
      expect(stored.body.content).toBe('New');
    }
  );

  test.each([
    ['looked-up', {}, 'looked-up'],
    [undefined, null, 'd-1'],
    [' ', { id: null }, 'd-1'],
    [null, { id: ' ' }, 'd-1'],
    [undefined, { id: 2 }, 'd-1'],
  ])('lookup ID %j and PATCH answer %j', async (id, answer, expected) => {
    callGraphAPI
      .mockResolvedValueOnce({ isDraft: true, id })
      .mockResolvedValueOnce(answer);
    const result = await update({ subject: 'New' });
    expect(result.isError).toBeUndefined();
    expect(result.text).not.toContain('undefined');
    expect(result._meta).toMatchObject({ draftId: expected, confirmed: false });
    expect(result.text).toContain(`\`${expected}\``);
    expect(result.text).toMatch(/accepted.*could not be confirmed/);
    expect(result.text).toMatch(/Next step: .*read-email/);
    expect(patches()).toEqual([['PATCH', { subject: 'New' }]]);
  });
});
