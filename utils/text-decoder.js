const { isUtf8 } = require('buffer');
const { decodeWindows1252 } = require('./windows-1252');

const CHARSET = /\bcharset\s*=\s*["']?([\w.:+-]+)/i;

/** Keep MIME's 8-bit line handling separate from whole files (#564). */
function decoderFor(charset, { fileBytes } = {}) {
  if (!charset || (!fileBytes && /^utf-?16/i.test(charset))) return null;
  try {
    const decoder = new TextDecoder(charset, { ignoreBOM: !fileBytes });
    const { encoding } = decoder;
    if (fileBytes) {
      // The fallback already prefers valid UTF-8 to Windows-1252 and its
      // aliases. ASCII reads the same either way (#564).
      if (encoding === 'utf-8' || encoding === 'windows-1252') return null;
      // Without a BOM, require whole code units and evidence of UTF-16.
      if (
        encoding.startsWith('utf-16') &&
        (fileBytes.length % 2 !== 0 ||
          (!fileBytes.includes(0) && isUtf8(fileBytes)))
      ) {
        return null;
      }
    }
    if (encoding === 'windows-1252') return decodeWindows1252;
    return (bytes) => decoder.decode(bytes);
  } catch {
    return null; // Unknown charset.
  }
}

function decodeAttachment(bytes, contentType) {
  // A byte-order mark overrides even an explicit charset (#564).
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.toString('utf8', 3);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.toString('utf16le', 2);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  const decode = decoderFor(CHARSET.exec(contentType)?.[1], {
    fileBytes: bytes,
  });
  if (decode) return decode(bytes);
  return isUtf8(bytes) ? bytes.toString('utf8') : decodeWindows1252(bytes);
}

module.exports = { CHARSET, decoderFor, decodeAttachment };
