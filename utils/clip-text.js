/**
 * Cutting text to a length, and the last check on text that leaves the server
 * (#529).
 *
 * JavaScript counts text in UTF-16 units, and most emoji take two. A plain
 * `slice` can leave one half behind (a lone surrogate), which strict JSON
 * parsers refuse, so the client may drop the whole answer. Cut text that
 * people or a client will see with `clipText` or `clipWithMark`.
 */

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * The most a cut moves back to keep a character whole. The longest emoji are
 * about 20 units; more than this is an endless run of accents or joiners.
 */
const MAX_STEP_BACK = 32;

const byteLength = (text) => Buffer.byteLength(text, 'utf8');

/** How many UTF-16 units of `text`, in whole code points, fit in `bytes`. */
function unitsWithin(text, bytes) {
  let units = 0;
  let used = 0;
  // Every unit is at least one byte, so nothing past this can fit.
  for (const char of text.slice(0, bytes + 1)) {
    used += byteLength(char);
    if (used > bytes) break;
    units += char.length;
  }
  return units;
}

/**
 * `text` with U+FFFD for each lone surrogate, as `toWellFormed` gives (that
 * needs Node 20). Good text comes back as it is.
 * @param {string} text
 * @returns {string}
 */
function wellFormed(text) {
  return text.replace(/\p{Surrogate}/gu, '\ufffd');
}

/**
 * Cut `text` to at most `units` UTF-16 units and `bytes` UTF-8 bytes, never
 * inside a character as a reader sees it (an accented letter, a flag, a joined
 * emoji): half of one is valid text, but shows something else. A character too
 * long for that is cut between code points, so a surrogate pair is never split.
 * A lone surrogate already in the text becomes U+FFFD, cut or not.
 * @param {string} text
 * @param {{units?: number, bytes?: number}} limits
 * @returns {string}
 */
function clipText(text, { units = Infinity, bytes = Infinity }) {
  let end = Math.min(units, text.length);
  if (bytes < Infinity && byteLength(text) > bytes) {
    end = Math.min(end, unitsWithin(text, bytes));
  }
  if (end >= text.length) return wellFormed(text);
  if (end <= 0) return '';

  // The character the cut falls in or before: whether it starts there depends
  // only on what comes earlier and on the one code point after the cut.
  const { index } = graphemes.segment(text.slice(0, end + 2)).containing(end);
  if (index > 0 && end - index <= MAX_STEP_BACK) {
    return wellFormed(text.slice(0, index));
  }

  const splitsPair = text.codePointAt(end - 1) > 0xffff;
  return wellFormed(text.slice(0, splitsPair ? end - 1 : end));
}

/**
 * `text`, or its first `units` UTF-16 units and `mark` when it is longer.
 * @param {string} text
 * @param {number} units
 * @param {string} [mark]
 * @returns {string}
 */
function clipWithMark(text, units, mark = '...') {
  return wellFormed(
    `${clipText(text, { units })}${text.length > units ? mark : ''}`
  );
}

/**
 * How many characters (code points) `text` holds: an emoji counts once, though
 * it takes two of the UTF-16 units that limits are counted in.
 * @param {string} text
 * @returns {number}
 */
function characterCount(text) {
  let count = 0;
  for (let i = 0; i < text.length; count += 1) {
    i += text.codePointAt(i) > 0xffff ? 2 : 1;
  }
  return count;
}

/**
 * `wellFormed` for every string in a value that will be sent as JSON, keys
 * included. Only what changes is copied; the value itself is never changed.
 * @param {*} value
 * @returns {*}
 */
function wellFormedValue(value) {
  if (typeof value === 'string') return wellFormed(value);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map(wellFormedValue);
    return items.every((item, i) => Object.is(item, value[i])) ? value : items;
  }
  const entries = Object.entries(value);
  const repaired = entries.map(([key, item]) => [
    wellFormed(key),
    wellFormedValue(item),
  ]);
  const same = repaired.every(
    ([key, item], i) => key === entries[i][0] && Object.is(item, entries[i][1])
  );
  return same ? value : Object.fromEntries(repaired);
}

module.exports = {
  characterCount,
  clipText,
  clipWithMark,
  wellFormed,
  wellFormedValue,
};
