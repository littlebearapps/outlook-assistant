/**
 * Length limits for the file and folder names the server chooses (#449).
 *
 * Most filesystems limit a name to 255 bytes, not characters: 85 CJK
 * characters are already 255 bytes in UTF-8. Names are cut by their UTF-8
 * length, between whole characters, and keep their extension.
 */

/**
 * Longest name the server chooses, in UTF-8 bytes, collision suffix and
 * extension included. Below 255 so a name still has room for what other
 * software adds, such as " (1)" on a copy.
 */
const MAX_NAME_BYTES = 240;

/** A longer "extension" is the end of a sentence with a dot in it. */
const MAX_EXTENSION_BYTES = 32;

const byteLength = (text) => Buffer.byteLength(text, 'utf8');

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** The longest run of whole `parts` within both limits. */
function takeWhole(parts, maxBytes, maxUnits) {
  let taken = '';
  let bytes = 0;
  for (const part of parts) {
    bytes += byteLength(part);
    if (bytes > maxBytes || taken.length + part.length > maxUnits) break;
    taken += part;
  }
  return taken;
}

/**
 * Cut `text` to at most `bytes` UTF-8 bytes and `units` UTF-16 units, never
 * inside a character as a reader sees it (an accented letter, a joined
 * emoji). A single character over the limit is cut between code points, so
 * a surrogate pair is never split.
 * @param {string} text
 * @param {{bytes?: number, units?: number}} limits
 * @returns {string}
 */
function clipText(text, { bytes = Infinity, units = Infinity }) {
  if (text.length <= units && byteLength(text) <= bytes) return text;
  // Every UTF-16 unit is at least one byte, so nothing past this can fit.
  const head = text.slice(0, Math.min(bytes, units) + 1);
  const segments = Array.from(graphemes.segment(head), (s) => s.segment);
  return takeWhole(segments, bytes, units) || takeWhole(head, bytes, units);
}

/**
 * Build `<base><suffix><extension>`, shortening `base` so that the whole name
 * is at most MAX_NAME_BYTES.
 * @param {string} base - Name without extension
 * @param {string} extension - Extension with its leading dot, or ''
 * @param {string} [suffix] - Collision suffix such as `-1`
 * @returns {string}
 */
function fitFileName(base, extension, suffix = '') {
  const room = MAX_NAME_BYTES - byteLength(suffix);
  if (byteLength(base) + byteLength(extension) <= room) {
    return `${base}${suffix}${extension}`;
  }
  if (byteLength(extension) > MAX_EXTENSION_BYTES) {
    return `${clipText(`${base}${extension}`, { bytes: room })}${suffix}`;
  }
  const clipped = clipText(base, { bytes: room - byteLength(extension) });
  return `${clipped}${suffix}${extension}`;
}

module.exports = { MAX_NAME_BYTES, clipText, fitFileName };
