/**
 * The format of a body the caller writes: an email, a draft or a calendar
 * event (#404). `bodyFormat` says which it is; without it, the tags in the
 * body decide.
 */

const BODY_FORMATS = ['text', 'html'];

/** The start of every `bodyFormat` parameter's description. */
const BODY_FORMAT_DESCRIPTION =
  'Format of `body`: `text` (shown exactly as written, with its line breaks) or `html` (tags are rendered; line breaks need <br> or <p>). When omitted, it is guessed: HTML tags such as <p>, <br>, <b> or <u> mean html, anything else is text.';

/** Void elements: they have no end tag. */
const VOID_TAGS = new Set(['br', 'hr']);

/** Elements whose end tag HTML lets an author leave out, plus `div`. */
const OPTIONAL_END_TAGS = new Set(['html', 'p', 'li', 'div']);

/**
 * Elements that mean HTML when closed or given an attribute. Words that are
 * also placeholders or XML names (address, title, label, time) are left out.
 */
const PAIRED_TAGS = new Set(
  (
    'a abbr b big blockquote body center cite code dd del dl dt em font ' +
    'h1 h2 h3 h4 h5 h6 i img ins kbd mark ol pre q s samp small span ' +
    'strike strong sub sup table tbody td tfoot th thead tr tt u ul'
  ).split(' ')
);

/** Attributes that may stand without a value. */
const BOOLEAN_ATTRIBUTES = new Set([
  'border',
  'compact',
  'download',
  'hidden',
  'ismap',
  'noshade',
  'nowrap',
  'reversed',
]);

const isSpace = (char) =>
  char === ' ' || char === '\n' || char === '\t' || char === '\r';
const isNameChar = (char) => char !== undefined && /[a-z0-9:_-]/i.test(char);

function skip(text, from, test) {
  let i = from;
  while (i < text.length && test(text[i])) i++;
  return i;
}

/**
 * Read a start tag from the text between its `<` and the next `<`. Strict on
 * purpose: `<b then c>` and `<b@example.com>` aren't tags.
 * @param {string} text
 * @returns {{name: string, hasValue: boolean}|null} `hasValue`: it has an
 *   attribute with a value. Null if this isn't a complete start tag.
 */
function readStartTag(text) {
  let i = skip(text, 0, isNameChar);
  const name = text.slice(0, i);
  let hasValue = false;
  for (;;) {
    const next = skip(text, i, isSpace);
    if (text[next] === '>') return { name, hasValue };
    if (text[next] === '/') {
      return text[next + 1] === '>' ? { name, hasValue } : null;
    }
    // Attributes are separated by white space
    if (next === i) return null;

    const nameEnd = skip(text, next, isNameChar);
    if (nameEnd === next) return null;
    i = skip(text, nameEnd, isSpace);
    if (text[i] !== '=') {
      const attribute = text.slice(next, nameEnd).toLowerCase();
      if (!BOOLEAN_ATTRIBUTES.has(attribute)) return null;
      i = nameEnd;
      continue;
    }
    i = skip(text, i + 1, isSpace);
    const quote = text[i];
    if (quote === '"' || quote === "'") {
      i = text.indexOf(quote, i + 1) + 1;
      if (i === 0) return null;
    } else {
      const end = skip(text, i, (char) => char !== '>' && !isSpace(char));
      if (end === i) return null;
      i = end;
    }
    hasValue = true;
  }
}

/** Whether the start tag in `text` shows that the whole body is HTML. */
function meansHtml(text, { before, closedLater }) {
  const tag = readStartTag(text);
  if (!tag) return false;
  const name = tag.name.toLowerCase();
  // `<HR>` is as likely to be a department as a rule
  if (VOID_TAGS.has(name)) return tag.name !== 'HR' || tag.hasValue;
  const optionalEnd = OPTIONAL_END_TAGS.has(name);
  if (!optionalEnd && !PAIRED_TAGS.has(name)) return false;
  if (tag.hasValue) return true;
  // Neither does anything without an attribute
  if (name === 'a' || name === 'img') return false;
  if (closedLater(name)) return true;
  // `List<P>` is a type, not a paragraph; `Hi Ann<p>` is one
  return optionalEnd && !(/\w/.test(before) && /^[A-Z]/.test(tag.name));
}

/**
 * Guess the format of a body from its tags. Only real HTML counts: a known
 * tag, complete, and closed where HTML needs it. Comparisons, addresses,
 * generics (`List<String>`) and placeholders (`<your name>`) are text.
 *
 * Each piece between two `<` is read on its own, so the time taken grows in
 * line with the length of the body.
 * @param {string} body
 * @returns {'html'|'text'}
 */
function detectBodyFormat(body) {
  if (typeof body !== 'string') return 'text';
  const pieces = body.split('<');

  // Where each element is closed last
  const lastClosed = new Map();
  for (let i = 1; i < pieces.length; i++) {
    if (pieces[i][0] !== '/') continue;
    const end = skip(pieces[i], 1, isNameChar);
    lastClosed.set(pieces[i].slice(1, end).toLowerCase(), i);
  }

  for (let i = 1; i < pieces.length; i++) {
    if (pieces[i].slice(0, 13).toLowerCase() === '!doctype html') return 'html';
    const context = {
      before: pieces[i - 1].slice(-1),
      closedLater: (name) => (lastClosed.get(name) || 0) > i,
    };
    if (meansHtml(pieces[i], context)) return 'html';
  }
  return 'text';
}

/**
 * The format to send a body in.
 * @param {string} body
 * @param {'text'|'html'} [bodyFormat] - The caller's choice
 * @returns {{format: 'text'|'html', guessed: boolean}}
 */
function bodyFormatOf(body, bodyFormat) {
  if (bodyFormat) return { format: bodyFormat, guessed: false };
  return { format: detectBodyFormat(body), guessed: Boolean(body) };
}

/** The format as previews and results show it. */
function bodyFormatLabel({ format, guessed }) {
  return guessed ? `${format} (guessed; bodyFormat sets it)` : format;
}

/**
 * Plain text as HTML that looks the same: line breaks and runs of spaces
 * kept, `<` and `&` shown as they are.
 * @param {string} text
 */
function textToHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\t/g, '    ')
    .replace(/ (?= )/g, '&nbsp;')
    .replace(/\r\n|\r|\n/g, '<br>');
}

/**
 * The text as HTML, for Graph fields that are HTML whatever the caller wrote:
 * event bodies, and the `comment` on a reply or forward draft (#493).
 * @param {string} text
 * @param {{format: 'text'|'html'}} bodyFormat - From `bodyFormatOf`
 */
function asHtml(text, { format }) {
  return format === 'text' ? textToHtml(text) : text;
}

/**
 * The Graph body of a calendar event, always HTML. Events accept
 * `contentType: text`, but Teams then drops the line breaks.
 * @param {string} body
 * @param {{format: 'text'|'html'}} bodyFormat - From `bodyFormatOf`
 * @returns {{contentType: 'HTML', content: string}}
 */
function eventBody(body, bodyFormat) {
  return { contentType: 'HTML', content: asHtml(body, bodyFormat) };
}

module.exports = {
  BODY_FORMATS,
  BODY_FORMAT_DESCRIPTION,
  detectBodyFormat,
  bodyFormatOf,
  bodyFormatLabel,
  textToHtml,
  asHtml,
  eventBody,
};
