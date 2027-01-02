/**
 * `export target=conversation format=html` (#453): the file is opened in a
 * browser, so nothing from a message may reach it as live markup. Fields and
 * plain-text bodies are escaped; an HTML body sits escaped in the `srcdoc` of
 * a sandboxed frame under a CSP that fetches nothing. Checked by hand in
 * Chrome 159 and Firefox against a listener: no script, no request.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleExportConversation } = require('../../email/conversations');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const FIELD = `"'></title></h1><img src=x onerror="alert(1)"><script>alert(2)</script>`;
const CSP =
  '<meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
  "base-uri 'none'; form-action 'none'\">";

let dir;

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('test_token');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-conv-html-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const message = (body, extra = {}) => ({
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  receivedDateTime: '2026-09-30T00:00:00Z',
  body,
  ...extra,
});
const html = (content) => message({ contentType: 'html', content });

async function exportHtml(...messages) {
  callGraphAPI.mockResolvedValue({
    value: messages.map((m, i) => ({ ...m, id: `m${i + 1}` })),
  });
  const result = await handleExportConversation({
    conversationId: 'c1',
    format: 'html',
    outputDir: dir,
  });
  return fs.readFileSync(result._meta.files[0], 'utf8');
}

const unescape = (text) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

/** Every element name that starts a tag in the page itself. */
const tagsIn = (page) =>
  new Set([...page.matchAll(/<([a-z][^\s/>]*)/gi)].map((m) => m[1]));

/** The document of each frame, as the browser will read it. */
const framesIn = (page) =>
  [...page.matchAll(/<iframe ([^>]*)srcdoc="([^"]*)"><\/iframe>/g)].map(
    ([, attributes, srcdoc]) => ({ attributes, document: unescape(srcdoc) })
  );

const OWN_TAGS = [
  ...['html', 'head', 'meta', 'title', 'style', 'body', 'h1', 'p', 'strong'],
  ...['hr', 'div', 'br', 'pre', 'iframe'],
];

const HOSTILE = [
  '<html><head><meta http-equiv="refresh" content="0;url=http://t.example/r">',
  '<style>@import url(http://t.example/c); p { background: url(http://t.example/u) }</style></head>',
  '<body onload="alert(1)"><p>Visible text</p><script>alert(1)</script>',
  '<img src="http://t.example/i"><img src=x onerror=alert(1)><svg onload=alert(1)>',
  '<a href="javascript:alert(1)">go</a></iframe>"\'><script>alert(1)</script>',
  '&quot;&gt;<script>alert(1)</script></body></html>',
].join('\n');

test('no message content becomes markup in the page', async () => {
  const page = await exportHtml(
    message(
      { contentType: 'html', content: HOSTILE },
      {
        subject: FIELD,
        from: { emailAddress: { name: FIELD, address: FIELD } },
        receivedDateTime: `2026-09-30T00:00:00Z`,
      }
    ),
    message(
      { contentType: 'text', content: `a < b\n</pre>${FIELD}` },
      { receivedDateTime: '2026-09-30T00:01:00Z', subject: FIELD }
    )
  );

  for (const tag of tagsIn(page)) expect(OWN_TAGS).toContain(tag);
  expect(page).not.toMatch(/<(title|h1)><\/\1>/);
  expect(unescape(page.match(/<title>(.*)<\/title>/)[1])).toBe(FIELD);
  expect(unescape(page.match(/<h1>(.*)<\/h1>/)[1])).toBe(FIELD);
  // The plain-text body is still all there to read.
  expect(unescape(page.match(/<pre>([\s\S]*)<\/pre>/)[1])).toBe(
    `a < b\n</pre>${FIELD}`
  );
});

test('a date that is not a date is escaped too', async () => {
  const page = await exportHtml(
    message({ contentType: 'text', content: 'x' }),
    message(
      { contentType: 'text', content: 'y' },
      { receivedDateTime: '<script>alert(1)</script>' }
    )
  );
  expect(page).not.toContain('<script');
  expect(page).toContain('&lt;script&gt;');
});

test('each HTML body gets its own sandboxed frame, whole and under the CSP', async () => {
  const page = await exportHtml(html(HOSTILE), html('<p>Second</p>'));
  const frames = framesIn(page);

  expect(frames).toHaveLength(2);
  for (const { attributes, document } of frames) {
    // An empty sandbox: no allow-scripts, allow-same-origin or allow-popups.
    expect(attributes).toMatch(/^sandbox title="/);
    expect(attributes).not.toContain('allow-');
    // Nothing of the message comes before the policy.
    expect(document).toMatch(
      /^<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/
    );
    expect(document).toContain(CSP);
  }
  expect(frames[0].document.endsWith(HOSTILE)).toBe(true);
  expect(frames[1].document.endsWith('<p>Second</p>')).toBe(true);
});

test('the page itself has the CSP, before any message content', async () => {
  const page = await exportHtml(html('<p>x</p>'));
  expect(page.indexOf(CSP)).toBeGreaterThan(0);
  expect(page.indexOf(CSP)).toBeLessThan(page.indexOf('<title>'));
  expect(page.indexOf('<meta charset="utf-8">')).toBeLessThan(1024);
});

test('link, iframe and frame elements in a body cannot exist (Chrome beacons)', async () => {
  const page = await exportHtml(
    html(
      '<link rel=prerender href=http://t.example/1><LINK\nrel=preconnect href=http://t.example>' +
        '<link/rel=prerender/href=http://t.example/2><<link rel=prerender href=http://t.example/3>' +
        '<iFrame srcdoc="&lt;link rel=prerender href=http://t.example/4&gt;"></iframe>' +
        '<frameset><frame src="http://t.example/5"></frameset><p>Linked text</p>'
    )
  );
  const [{ document }] = framesIn(page);
  expect(document).not.toMatch(/<(link|iframe|frame)/i);
  expect(document).toContain('<p>Linked text</p>');
});

test('the frame height follows the length of the text, within bounds', async () => {
  const height = async (content) => {
    const [{ attributes }] = framesIn(await exportHtml(html(content)));
    return Number(attributes.match(/height: (\d+)px/)[1]);
  };
  const short = await height('<p>Hi</p>');
  const long = await height('<p>A line of text</p>'.repeat(40));
  const huge = await height('<p>A line of text</p>'.repeat(5000));

  expect(short).toBeGreaterThanOrEqual(120);
  expect(long).toBeGreaterThan(short * 3);
  expect(huge).toBeGreaterThan(long);
  expect(huge).toBeLessThanOrEqual(6000);
});

test('a message with no body or sender still exports', async () => {
  const page = await exportHtml(
    message(undefined, { from: undefined, subject: null })
  );
  expect(page).toContain('<title>Email Conversation</title>');
  expect(page).toContain('<pre></pre>');
  expect(page).not.toMatch(/undefined|null/);
});
