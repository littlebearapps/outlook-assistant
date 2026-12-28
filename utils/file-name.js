/**
 * Length limits for the file and folder names the server chooses (#449).
 *
 * Most filesystems limit a name to 255 bytes, not characters: 85 CJK
 * characters are already 255 bytes in UTF-8. Names are cut by their UTF-8
 * length, between whole characters, and keep their extension.
 */

const { clipText, wellFormed } = require('./clip-text');

/**
 * Longest name the server chooses, in UTF-8 bytes, collision suffix and
 * extension included. Below 255 so a name still has room for what other
 * software adds, such as " (1)" on a copy.
 */
const MAX_NAME_BYTES = 240;

/** A longer "extension" is the end of a sentence with a dot in it. */
const MAX_EXTENSION_BYTES = 32;

const byteLength = (text) => Buffer.byteLength(text, 'utf8');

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
    return wellFormed(`${base}${suffix}${extension}`);
  }
  if (byteLength(extension) > MAX_EXTENSION_BYTES) {
    const clipped = clipText(`${base}${extension}`, { bytes: room });
    return wellFormed(`${clipped}${suffix}`);
  }
  const clipped = clipText(base, { bytes: room - byteLength(extension) });
  return wellFormed(`${clipped}${suffix}${extension}`);
}

module.exports = { MAX_NAME_BYTES, fitFileName };
