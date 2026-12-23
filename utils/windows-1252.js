/**
 * The windows-1252 characters for 0x80 to 0x9F; every other byte is the same
 * as in Latin-1. HTML reads the numeric references &#128; to &#159; as these
 * too (&#146; is ’). The five unassigned ones (0x81, 0x8D, 0x8F, 0x90, 0x9D)
 * are null.
 */
const WINDOWS_1252 = [
  0x20ac,
  null,
  0x201a,
  0x0192,
  0x201e,
  0x2026,
  0x2020,
  0x2021,
  0x02c6,
  0x2030,
  0x0160,
  0x2039,
  0x0152,
  null,
  0x017d,
  null,
  null,
  0x2018,
  0x2019,
  0x201c,
  0x201d,
  0x2022,
  0x2013,
  0x2014,
  0x02dc,
  0x2122,
  0x0161,
  0x203a,
  0x0153,
  null,
  0x017e,
  0x0178,
];

/**
 * Decode bytes as windows-1252. Node 20's own `TextDecoder` reads this range
 * as Latin-1, so "€" and curly quotes became control characters (#487).
 * An unassigned byte stays the control character it is, as in `TextDecoder`.
 * @param {Buffer} bytes
 * @returns {string}
 */
function decodeWindows1252(bytes) {
  return Array.from(bytes.toString('latin1'), (char) => {
    const code = char.charCodeAt(0);
    return String.fromCharCode(WINDOWS_1252[code - 0x80] ?? code);
  }).join('');
}

module.exports = { WINDOWS_1252, decodeWindows1252 };
