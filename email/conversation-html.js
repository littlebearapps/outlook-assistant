/**
 * The `html` file of a conversation export (#453).
 *
 * Message content is written by strangers and the file is opened in a
 * browser, which, unlike a mail client, runs scripts and loads remote images.
 * So nothing from a message reaches the page as markup:
 * - every field and plain-text body is escaped;
 * - each HTML body goes, escaped, into the `srcdoc` of its own
 *   `<iframe sandbox>`: no scripts, forms, pop-ups or navigation of the page;
 * - a Content-Security-Policy, in the page and again in each frame, allows
 *   inline styles and `data:` images only, so opening the file fetches nothing;
 * - `<link>`, `<iframe>` and `<frame>` elements in a body are renamed
 *   (`disarmBeacons`), as Chrome contacts their hosts despite both of these.
 *
 * Links stay live: a Ctrl-click or middle-click opens a new tab, and a plain
 * click may connect. `<base target>` doesn't stop that, the message's own
 * style overrides `pointer-events: none`, and `inert` also stops the reader
 * selecting text and hides the message from screen readers.
 */
const { formatMoment } = require('../utils/datetime');
const {
  formatEmailAddress,
  stripHtml,
} = require('../utils/response-formatter');

const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
  "base-uri 'none'; form-action 'none'\">";

/** Start of every frame's document, before any message content. */
const FRAME_HEAD =
  `<!DOCTYPE html><html><head><meta charset="utf-8">${CSP_META}` +
  '<meta http-equiv="x-dns-prefetch-control" content="off">' +
  '<style>body { font-family: Arial, sans-serif; overflow-wrap: anywhere; }</style>';

const PAGE_STYLE = `
body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; overflow-wrap: anywhere; }
.message { border: 1px solid #ddd; margin: 20px 0; padding: 15px; border-radius: 5px; }
.header { color: #666; font-size: 0.9em; margin-bottom: 10px; }
.body pre { white-space: pre-wrap; }
.body iframe { width: 100%; border: 0; background: #fff; resize: vertical; }
`;

const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * Escape a value for HTML text or a quoted attribute.
 * @param {*} value - null and undefined become ''
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/**
 * Rename every `<link>`, `<iframe>` and `<frame>` in a message body to an
 * unknown element. Even in a sandboxed frame whose policy allows nothing,
 * Chrome (seen in 159) fetches a `rel="prerender"` link and connects to a
 * `rel="preconnect"` or `<frame src>` host: a tracking beacon. An inner
 * `<iframe srcdoc>` could carry the same link entity-encoded. This isn't a
 * sanitiser: an HTML parser starts a tag only at a literal `<` followed by
 * its name, in any ASCII case, so after this none of them can exist. Nothing
 * readable is lost: the policy blocks what they would load anyway.
 * @param {string} html
 * @returns {string}
 */
function disarmBeacons(html) {
  return html.replace(/<(link|i?frame)/gi, '<x-$1');
}

const CHARS_PER_LINE = 90;
const LINE_PX = 24;
const MIN_FRAME_PX = 160;
const MAX_FRAME_PX = 6000;

/**
 * A frame height for an HTML body. A sandboxed frame can't size itself
 * without scripts, so this estimates it from the text; the reader can scroll
 * the frame or drag its corner when the guess is short.
 * @param {string} html
 * @returns {number} - CSS pixels
 */
function frameHeight(html) {
  const lines = stripHtml(html)
    .split('\n')
    .reduce(
      (sum, line) => sum + Math.max(1, Math.ceil(line.length / CHARS_PER_LINE)),
      0
    );
  const px = lines * LINE_PX + 80;
  return Math.min(Math.max(px, MIN_FRAME_PX), MAX_FRAME_PX);
}

/**
 * One message body: a sandboxed frame for HTML, escaped text otherwise.
 * @param {{contentType?: string, content?: string}} [body]
 * @param {number} number - 1-based message number, for the frame's title
 * @returns {string}
 */
function bodyHtml(body, number) {
  const content = body?.content || '';
  if (body?.contentType !== 'html') return `<pre>${escapeHtml(content)}</pre>`;
  return (
    `<iframe sandbox title="Message ${number} body" ` +
    `style="height: ${frameHeight(content)}px" ` +
    `srcdoc="${escapeHtml(FRAME_HEAD + disarmBeacons(content))}"></iframe>`
  );
}

/**
 * The whole conversation as one self-contained HTML page.
 * @param {Array<object>} messages - Graph messages, in the order to show
 * @param {string} exportedAt - ISO timestamp
 * @returns {string}
 */
function conversationHtml(messages, exportedAt) {
  const title = escapeHtml(messages[0].subject || 'Email Conversation');
  const page = [
    '<!DOCTYPE html>',
    '<html><head>',
    '<meta charset="utf-8">',
    CSP_META,
    `<title>${title}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    '</head><body>',
    `<h1>${title}</h1>`,
    `<p><strong>Messages:</strong> ${messages.length} | <strong>Exported:</strong> ${escapeHtml(formatMoment(exportedAt))}</p>`,
    '<hr>',
  ];
  messages.forEach((msg, i) => {
    const from = formatEmailAddress(msg.from?.emailAddress);
    page.push(
      '<div class="message">',
      '<div class="header">',
      ...(msg.from === undefined
        ? []
        : [`<strong>From:</strong> ${escapeHtml(from)}<br>`]),
      `<strong>Date:</strong> ${escapeHtml(formatMoment(msg.receivedDateTime))}<br>`,
      `<strong>Subject:</strong> ${escapeHtml(msg.subject || '(no subject)')}`,
      '</div>',
      `<div class="body">${bodyHtml(msg.body, i + 1)}</div>`,
      '</div>'
    );
  });
  page.push('</body></html>');
  return page.join('\n');
}

module.exports = { conversationHtml };
