// Server-chosen file names fit the 255-byte limit most filesystems have
// (#449): measured in UTF-8 bytes, whole characters only, extension kept.
const { expectLinear } = require('../helpers/linear-time');

const { clipText } = require('../../utils/clip-text');
const { MAX_NAME_BYTES, fitFileName } = require('../../utils/file-name');

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const hasLoneSurrogate = (text) => /\p{Surrogate}/u.test(text);
const FAMILY = '👨‍👩‍👧‍👦'; // 7 code points joined with ZWJ, 25 bytes

describe('clipText', () => {
  test('returns text that fits as it is', () => {
    expect(clipText('report', { bytes: 6 })).toBe('report');
    expect(clipText('', { bytes: 6 })).toBe('');
  });

  test.each([
    ['CJK', '報'],
    ['emoji outside the BMP', '😀'],
    ['ZWJ emoji', FAMILY],
    ['combining accents', 'e\u0301'],
  ])('cuts %s between whole characters', (_label, char) => {
    for (let limit = bytes(char); limit < bytes(char) * 3 + 3; limit++) {
      const clipped = clipText(char.repeat(20), { bytes: limit });
      expect(clipped).toBe(char.repeat(Math.floor(limit / bytes(char))));
    }
  });

  test('counts UTF-16 units too, without splitting a character', () => {
    expect(clipText(`${'a'.repeat(49)}😀b`, { units: 50 })).toBe(
      'a'.repeat(49)
    );
    expect(clipText('a'.repeat(60), { units: 50 })).toBe('a'.repeat(50));
  });

  test('one character longer than the limit is cut between code points', () => {
    const clipped = clipText(`e${'\u0301'.repeat(500)}`, { bytes: 100 });
    expect(bytes(clipped)).toBeGreaterThan(90);
    expect(bytes(clipped)).toBeLessThanOrEqual(100);

    const sparse = clipText(`😀${'\u200d😀'.repeat(500)}`, { bytes: 100 });
    expect(sparse.length).toBeGreaterThan(0);
    expect(hasLoneSurrogate(sparse)).toBe(false);
  });

  test('a very long name is cut quickly', async () => {
    const result = await expectLinear(
      (n) => '報'.repeat(n),
      2_000_000,
      (text) => clipText(text, { bytes: 240 })
    );
    expect(bytes(result)).toBe(240);
  });
});

describe('fitFileName', () => {
  test('joins the parts of a name that fits', () => {
    expect(fitFileName('report', '.pdf')).toBe('report.pdf');
    expect(fitFileName('report', '.pdf', '-3')).toBe('report-3.pdf');
    expect(fitFileName('notes', '')).toBe('notes');
  });

  test.each([1, 80, 85, 150, 400])(
    '%i CJK characters: within the limit, extension and suffix kept',
    (count) => {
      for (const suffix of ['', '-1', '-999']) {
        const name = fitFileName('報'.repeat(count), '.pdf', suffix);
        expect(bytes(name)).toBeLessThanOrEqual(MAX_NAME_BYTES);
        expect(name.endsWith(`報${suffix}.pdf`)).toBe(true);
      }
    }
  );

  test('a very long "extension" is cut as part of the name', () => {
    const name = fitFileName('v1', `.${'報'.repeat(200)}`, '-2');
    expect(bytes(name)).toBeLessThanOrEqual(MAX_NAME_BYTES);
    expect(name).toMatch(/^v1\.報+-2$/);
  });
});

test.each([
  ['a name that fits', 'report', '.p\ud83d'],
  ['a cut name', 'r'.repeat(300), '.p\ud83d'],
  [
    'a cut name with a long extension',
    'r'.repeat(300),
    `.\ude00${'p'.repeat(40)}`,
  ],
])('no half of an emoji from the extension: %s', (_name, base, extension) => {
  const name = fitFileName(base, extension, '-1');
  expect(name).not.toMatch(/\p{Surrogate}/u);
  expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(MAX_NAME_BYTES);
});
