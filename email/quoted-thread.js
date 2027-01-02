/**
 * The quoted thread in a reply or forward draft (#507). It is part of the
 * draft's body, so writing a new body removes it, unless the new text is put
 * above it here. When the thread can't be told apart from the rest with
 * certainty, nothing is guessed: the caller is told, and decides.
 */
const { asHtml } = require('../utils/body-format');
const {
  htmlTags,
  layoutMark,
  stripHtml,
} = require('../utils/response-formatter');
const { clipText } = require('../utils/clip-text');

/** Graph fields `planBody` reads. */
const BODY_FIELDS = ['body', 'conversationIndex'];

/**
 * The element Exchange starts the quoted message with, in the drafts it
 * makes. The original's own copy of it, further down, is renamed `x_…`.
 */
const THREAD_ID = /\sid\s*=\s*(["']?)divRplyFwdMsg\1(?=[\s>])/i;

/**
 * Where the first thread marker starts, or -1. The tag is found before its ID
 * is looked for: one pattern for both takes minutes on a hostile message.
 */
function threadStart(html) {
  for (const { 0: tag, index } of html.matchAll(/<div\b[^<>]*>/gi)) {
    if (THREAD_ID.test(tag)) return index;
  }
  return -1;
}

/** The line Exchange draws just above it. */
const LINE_BEFORE = /<hr\b[^<>]*>\s*$/i;

/**
 * Other ways mail programs mark a quoted message, in HTML and in text.
 * A bare <blockquote> needs more context (#576).
 */
const QUOTE_SIGNS = [
  /<blockquote\b(?!\s*>)/i,
  /\b(?:gmail_(?:quote|attr)|yahoo_quoted|appendonsend|divRplyFwdMsg)\b/i,
  /\b(?:reference-message-container|ms-outlook-mobile-reference-message)\b/i,
  /\bmoz-(?:cite-prefix|forward-container|email-headers-table)\b/i,
  /border-top:\s*solid\s+#(?:E1E1E1|B5C4DF)/i,
  /^[ \t]*_{20,}[ \t]*$/m,
  /-{3}\s*(?:Original|Forwarded) Message\s*-{3}/i,
];
const quotesMail = (text) => QUOTE_SIGNS.some((sign) => sign.test(text));

/**
 * Signs, in any language, that text above a thread may quote a newer message:
 * its sender as `Ann <ann@example.com>`, or a heading between dashes. Too
 * common in ordinary text to look for anywhere else.
 */
const POSSIBLE_QUOTE_SIGNS = [
  /&lt;(?:<a\b[^<>]{0,500}>)?[^\s<>&@]{1,64}@[^\s<>&@]{1,255}(?:<\/a>)?&gt;/i,
  /(?<!-)-{5,}[ \t]?[^\s<>-][^<>\r\n-]{2,60}-{5,}/,
];

/**
 * Further signs of a quote in a draft that could be a reply or forward: a line,
 * names Exchange renamed, `>` lines, an address in brackets, a mail header.
 */
const REPLY_QUOTE_SIGNS = [
  ...POSSIBLE_QUOTE_SIGNS,
  /<hr\b/i,
  /\s(?:id|class)\s*=\s*["']?x_/i,
  /<[^\s<>@]{1,64}@[^\s<>@]{1,255}>/,
  /^(?:[^\r\n:<>]{1,40}:[ \t][^\r\n]*\r?\n){3}/m,
  /<b>[^<>:]{1,40}:\s*<\/b>/i,
];

// A signature can have several bold labels. After a rule we can't safely
// tell it from a mail header, so even that signature stops the edit (#576).
function hasHeaderAfterRule(html) {
  if (!/<hr\b/i.test(html)) return false;
  // Word wraps labels in spans and fonts. Strip inline formatting once,
  // keeping bold and block boundaries so separate lines can't join (#576).
  let at = -1;
  let marked = '';
  for (const { index, end, name, slash } of htmlTags(html)) {
    if (!name) continue;
    const tag = name.toLowerCase();
    if (at === -1) {
      if (tag === 'hr' && !slash) at = end;
    } else if (tag !== 'b' && tag !== 'strong' && !layoutMark(slash, tag)) {
      marked += html.slice(at, index);
      at = end;
    }
  }
  if (at === -1) return false;
  marked += html.slice(at);
  const label =
    /<(b|strong)\b[^<>]*>[^<>:：]{1,40}(?:[:：]\s*<\/\1>|<\/\1>\s*[:：])/gi;
  return label.test(marked) && label.test(marked);
}

// An opening alone can also introduce somebody else's words (#576).
const INTRODUCTIONS = [
  /^as (?:you|we|i)(?= |$)/i,
  /^(?:you|we|i) (?:said|asked|mentioned|noted|suggested)(?= |$)/i,
  /^here(?: is| are|'s| it is)(?= |$)/i,
  /^(?:below (?:is|are)|see below)(?= |$)/i,
  /^(?:from|regarding|about) (?:our|your|my)(?= |$)/i,
];
const REPORTING_VERBS = [
  /\b(?:wrote|writes|said|says|sent|sends|told|tells|stated|states)\b/i,
  /\b(?:replied|replies|responded|responds|answered|answers|asked|asks)\b/i,
  /\b(?:mentioned|mentions|noted|suggested|suggests|commented|added|adds)\b/i,
  /\b(?:posted|posts|forwarded|forwards|emailed|emails)\b/i,
];

// Words that only go with a person. "Emails sent:" and "Questions asked:"
// can be labels of a table (#576).
const ATTRIBUTION = /\b(?:wrote|writes|said|says)\b/i;

function ownIntroduction(line) {
  const text = line
    .slice(0, -1)
    .trimEnd()
    .replace(/&rsquo;|’/gi, "'");
  if (!INTRODUCTIONS.some((opening) => opening.test(text))) return false;
  // Only the first letter and the word I may be capitals (#576).
  if (!/^[A-Za-z][a-z'-]*(?: (?:[a-z'-]+|I))*$/.test(text)) return false;
  // "As you said" is fine, "Here is what sam said" isn't.
  const rest = text.replace(
    /\b(?:you|we|i) (?:said|asked|mentioned|noted|suggested)\b/gi,
    ' '
  );
  return !REPORTING_VERBS.some((verb) => verb.test(rest));
}

/** Inline tags join text. Source breaks are spaces except before a > (#576). */
function quotesInHtml(html) {
  let line = '';
  let firstInCell = false;
  let afterColon = false;
  let attributed = false;
  let tables = 0;

  function finishLine() {
    const visible = line.replace(/&(?:nbsp|#0*160|#x0*a0);/gi, ' ');
    line = '';
    // Outlook can wrap the first comparison in several blocks (#576).
    for (const part of visible.split(/[\r\n\u2028\u2029]/)) {
      const start = part.trimStart();
      if (!start) continue;
      // "Ann wrote:" before the table makes the cell a quote (#576).
      const comparison = firstInCell && !attributed;
      if (!comparison && /^(?:>|&gt;|&#62;|&#x3e;)/i.test(start)) return true;
      firstInCell = false;
    }
    const text = visible.replace(/\s+/g, ' ').trim();
    if (text) {
      afterColon = /[:：]$/.test(text) && !ownIntroduction(text);
      // Before a table it holds for every cell. In one it is a label,
      // such as "Emails sent:".
      if (tables === 0) {
        attributed = afterColon && ATTRIBUTION.test(text);
      }
    }
    return false;
  }

  let at = 0;
  for (const { index, end, slash, name } of htmlTags(html)) {
    line += html.slice(at, index);
    at = end;
    if (!name) continue;
    const tag = name.toLowerCase();
    if (tag !== 'body' && !layoutMark(slash, tag)) continue;
    if (finishLine()) return true;
    if (!slash && tag === 'blockquote' && (afterColon || attributed)) {
      return true;
    }
    if (tag === 'table') tables = Math.max(0, tables + (slash ? -1 : 1));
    if (tag === 'td' || tag === 'th') firstInCell = !slash;
    else if (slash || tag === 'br') firstInCell = false;
  }
  line += html.slice(at);
  return finishLine();
}

// A plain-text copy can lose even the '>' before the original (#576).
const TEXT_QUOTE_LINE = /^[ \t]*(?:&gt;|>)/m;
const TEXT_ATTRIBUTION = /^.+ wrote[ \t]*[:：][ \t]*$/im;

/** Length of a new message's conversation index; each reply adds 5 bytes. */
const NEW_MESSAGE_INDEX_BYTES = 22;

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col', 'wbr']);
/** Elements that end by themselves when the one around them ends. */
const OPTIONAL_END_TAGS = new Set(
  'p li dt dd tr td th thead tbody tfoot colgroup'.split(' ')
);
/** Elements allowed in text that goes above a thread. */
const CONTENT_TAGS = new Set([
  ...VOID_TAGS,
  ...OPTIONAL_END_TAGS,
  ...(
    'a abbr address b bdi bdo big blockquote caption center cite code del ' +
    'div dl em figcaption figure font h1 h2 h3 h4 h5 h6 i ins kbd mark ol ' +
    'pre q s samp section small span strike strong sub sup table tt u ul var'
  ).split(' '),
]);
/** Elements whose content isn't read as HTML, so tags can't be counted. */
const OPAQUE_TAGS = new Set(
  (
    'iframe math noembed noframes noscript plaintext script select style ' +
    'svg template textarea title xmp'
  ).split(' ')
);

const START_TAG =
  /<([a-z][a-z0-9:]*)(?:[ \t\r\n\f]+[a-z_:][\w:.-]*(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t\r\n\f]*\/?>/iy;
const END_TAG = /<\/([a-z][a-z0-9:]*)[ \t\r\n\f]*>/iy;
/** A comment every HTML reader ends in the same place. */
const COMMENT = /<!--(?!-?>)(?:(?!--!?>|<!--)[^])*-->/y;

/** Match a sticky pattern at one place. */
function matchAt(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/**
 * Why a piece of HTML can't stand on its own, or null if it can: every
 * element it opens is closed in it, and it closes nothing it didn't open.
 * Stricter than browsers on purpose: whatever they might read differently is
 * a problem.
 * @param {string} html
 * @param {{anyTag?: boolean}} [options] - anyTag: also accept elements
 *   outside CONTENT_TAGS, for HTML Exchange wrote
 * @returns {string|null} e.g. "<b> is not closed"
 */
function fragmentProblem(html, { anyTag = false } = {}) {
  const open = [];
  let at = html.indexOf('<');
  while (at !== -1) {
    let next = at + 1;
    // `<` before anything else is just text, as in `a < b`
    if (/[a-z/!?]/i.test(html[next] || '')) {
      const start = matchAt(START_TAG, html, at);
      const end = start ? null : matchAt(END_TAG, html, at);
      const other = start || end || matchAt(COMMENT, html, at);
      if (!other) {
        const shown = clipText(html.slice(at, at + 40), { units: 20 }).replace(
          /\s+/g,
          ' '
        );
        return `"${shown}" is not a complete tag`;
      }
      next = at + other[0].length;
      if (start) {
        const name = start[1].toLowerCase();
        if (OPAQUE_TAGS.has(name) || !(anyTag || CONTENT_TAGS.has(name))) {
          return `<${name}> can't be used there`;
        }
        if (!VOID_TAGS.has(name)) open.push(name);
      } else if (end) {
        const name = end[1].toLowerCase();
        while (open.at(-1) !== name && OPTIONAL_END_TAGS.has(open.at(-1))) {
          open.pop();
        }
        if (open.pop() !== name) return `</${name}> closes nothing`;
      }
    }
    at = html.indexOf('<', next);
  }
  const unclosed = open.find((name) => !OPTIONAL_END_TAGS.has(name));
  return unclosed ? `<${unclosed}> is not closed` : null;
}

/**
 * Where the header starts in a reply to a plain-text message, or -1. Exchange
 * builds that one differently: your text and the header share one <div>, the
 * header's ID is already renamed, and the original follows as "PlainText"
 * (in a quoted HTML message that would be `x_PlainText`).
 */
const PLAIN_ID = /\sid\s*=\s*"x_divRplyFwdMsg"/i;
const PLAIN_ORIGINAL = '<div class="PlainText">';
const AFTER_PLAIN_HEADER =
  /<\/div>\s*<\/div>\s*<\/div>\s*<font\b[^<>]*>\s*<span\b[^<>]*>\s*$/i;

function plainThreadStart(html) {
  for (const { 0: tag, index } of html.matchAll(/<div\b[^<>]*>/gi)) {
    if (PLAIN_ID.test(tag)) {
      const original = html.indexOf(PLAIN_ORIGINAL, index);
      const end = html.slice(Math.max(index, original - 500), original);
      return original !== -1 && AFTER_PLAIN_HEADER.test(end) ? index : -1;
    }
  }
  return -1;
}

/**
 * Split a draft's HTML around the text above its quoted thread.
 * @param {string} html
 * @returns {{before: string, thread: string}|null} `before`: up to and
 *   including `<body>` (and the <div> a plain-text original adds); null when
 *   the thread can't be found with certainty
 */
function splitAtThread(html) {
  const marker = threadStart(html);
  const start = marker === -1 ? plainThreadStart(html) : marker;
  if (start === -1) return null;
  const line = LINE_BEFORE.exec(html.slice(0, start));
  const threadAt = line ? line.index : start;
  // A body tag that can't be read with its quotes is no place to insert at
  const bodyAt = html.slice(0, threadAt).search(/<body\b/i);
  const body = bodyAt === -1 ? null : matchAt(START_TAG, html, bodyAt);
  if (bodyAt !== -1 && !body) return null;
  // …nor one whose attributes hold what looked like the thread
  if (body && bodyAt + body[0].length > threadAt) return null;
  let textAt = body ? bodyAt + body[0].length : 0;
  if (marker === -1) {
    const wrapper = matchAt(/\s*<div>/iy, html, textAt);
    if (!body || !wrapper) return null;
    textAt += wrapper[0].length;
  }
  // The text being replaced must not itself quote mail (then the marker
  // belongs to an older message), nor hold an element the thread is inside.
  const text = html.slice(textAt, threadAt);
  if (
    quotesMail(text) ||
    POSSIBLE_QUOTE_SIGNS.some((sign) => sign.test(text)) ||
    hasHeaderAfterRule(text) ||
    quotesInHtml(text) ||
    fragmentProblem(text, { anyTag: true })
  ) {
    return null;
  }
  return { before: html.slice(0, textAt), thread: html.slice(threadAt) };
}

/** The line and header Outlook starts a quoted message with in plain text. */
const TEXT_THREAD =
  /^_{20,}[ \t]*\r?\n(?:[^\r\n:]{1,40}:[^\r\n]*(?:\r?\n|$)){3}/m;

/** The same split for a plain-text draft. */
function splitTextAtThread(content) {
  const start = TEXT_THREAD.exec(content);
  if (!start) return null;
  const text = content.slice(0, start.index);
  const quoted = [
    quotesMail(text),
    TEXT_ATTRIBUTION.test(text),
    TEXT_QUOTE_LINE.test(text),
    ...REPLY_QUOTE_SIGNS.map((s) => s.test(text)),
  ];
  return quoted.includes(true) ? null : { thread: content.slice(start.index) };
}

/** A body longer than this is never empty, and isn't searched to find out. */
const MAX_EMPTY_CHARS = 20_000;

/** Whether there is nothing to see in a body. */
function isEmpty(content) {
  return (
    content.length <= MAX_EMPTY_CHARS &&
    !/<img\b/i.test(content) &&
    stripHtml(content).trim() === ''
  );
}

/**
 * Whether a body may quote a message. A reply or forward is searched for more
 * signs than a new message; one with none holds only the writer's own text,
 * as a reply created with `body` does.
 */
function mayHaveThread({ conversationIndex }, content, isHtml) {
  if (quotesMail(content)) return true;
  // Only a new message can skip the extra reply checks (#573).
  const index =
    typeof conversationIndex === 'string'
      ? Buffer.from(conversationIndex, 'base64')
      : null;
  return (
    index?.length !== NEW_MESSAGE_INDEX_BYTES &&
    (REPLY_QUOTE_SIGNS.some((sign) => sign.test(content)) ||
      (isHtml
        ? quotesInHtml(content)
        : TEXT_ATTRIBUTION.test(content) || TEXT_QUOTE_LINE.test(content)))
  );
}

const REPLACE_STEP =
  'to replace the whole body, thread included, ask the user, then repeat the call with replaceThread: true.';

/**
 * The body to write for `draft` action=update, and what happens to the old
 * one. Refuses rather than drop a quoted thread nobody said to drop.
 * @param {object} draft - The draft with its BODY_FIELDS
 * @param {string} text - The new text
 * @param {{format: 'text'|'html'}} bodyFormat - From `bodyFormatOf`
 * @returns {{body: object, note: string, keepsThread?: boolean}|{problem: string, nextStep: string}}
 *   keepsThread: the body holds the thread as read, so it must not be written
 *   over a newer version of the draft
 */
function planBody(draft, text, bodyFormat) {
  const whole = { contentType: bodyFormat.format, content: text };
  const { contentType, content } = draft.body || {};
  // An unread body could hold a whole thread (#573).
  const type = typeof contentType === 'string' && contentType.toLowerCase();
  if (typeof content !== 'string' || (type !== 'html' && type !== 'text')) {
    return {
      problem:
        'the old body or its format could not be read, so a new body might remove a quoted thread',
      nextStep: `Try again or edit the draft in Outlook. If you want ${REPLACE_STEP}`,
    };
  }
  if (isEmpty(content)) return { body: whole, note: '' };

  const isHtml = type === 'html';
  const split = isHtml ? splitAtThread(content) : splitTextAtThread(content);
  if (!split) {
    // A thread is there, even if the index says it's a new message (#576).
    const marked =
      isHtml && /\sid\s*=\s*["']?(?:x_)?divRplyFwdMsg\b/i.test(content);
    if (!marked && !mayHaveThread(draft, content, isHtml)) {
      return {
        body: whole,
        note: '**Old body**: replaced (no quoted thread was found in it)\n',
      };
    }
    return {
      problem:
        'it looks like a reply or forward, and where its quoted thread starts could not be found, so a new body might remove the thread',
      nextStep: `Tell the user. They can edit the draft in Outlook, or ${REPLACE_STEP}`,
    };
  }

  const note =
    '**Quoted thread**: kept below the new text; everything above it was replaced\n';
  const isText = !isHtml && bodyFormat.format === 'text';
  if (isText && !TEXT_THREAD.test(text)) {
    return {
      body: { contentType: 'text', content: `${text}\r\n\r\n${split.thread}` },
      note,
      keepsThread: true,
    };
  }

  const html = asHtml(text, bodyFormat);
  let problem = fragmentProblem(html);
  if (threadStart(html) !== -1 || isText) {
    problem = 'it already holds a quoted thread';
  } else if (!isHtml) {
    problem = 'the draft is plain text and the new body is HTML';
  }
  if (problem) {
    return {
      problem: `the new body can't go above the draft's quoted thread: ${problem}`,
      nextStep: `Pass only the new text (the thread is kept without it), as plain text with bodyFormat=text or as simple HTML with every tag closed and no <html>, <body> or <style>; or, ${REPLACE_STEP}`,
    };
  }
  return {
    body: {
      contentType: 'html',
      content: `${split.before}<div>${html}</div>${split.thread}`,
    },
    note,
    keepsThread: true,
  };
}

module.exports = { BODY_FIELDS, planBody, fragmentProblem };
