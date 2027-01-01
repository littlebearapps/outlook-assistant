/**
 * The one way to cut text to a length, and the check that text holds no half
 * of a surrogate pair (#529).
 */
const { expectGrowth, expectLinear } = require('../helpers/linear-time');

const {
  clipText,
  clipWithMark,
  wellFormed,
  wellFormedValue,
} = require('../../utils/clip-text');
const {
  truncateText,
  formatEmailContent,
} = require('../../utils/response-formatter');

const LONE = /\p{Surrogate}/u;
const HIGH = '\ud83d';
const LOW = '\ude00';

describe('clipText', () => {
  test('leaves text within the limit alone', () => {
    expect(clipText('', { units: 5 })).toBe('');
    expect(clipText('hello', { units: 5 })).toBe('hello');
    expect(clipText('hell😀', { units: 6 })).toBe('hell😀');
    expect(clipText('hello', { units: Infinity })).toBe('hello');
  });

  test.each([
    ['an emoji', '😀'],
    ['a joined emoji', '👩‍👩‍👧'],
    ['a flag', '🇦🇺'],
    ['a skin tone', '👍🏽'],
    ['an accent written on its own', 'e\u0301'],
    ['a line break', '\r\n'],
  ])('shows %s whole or not at all', (_name, char) => {
    for (let at = 0; at <= 12; at += 1) {
      const before = 'a'.repeat(at);
      const clipped = clipText(`${before}${char}bbbbbbbbbbbb`, { units: 12 });
      const fits = at + char.length <= 12;
      expect(clipped).toBe(
        fits ? `${before}${char}${'b'.repeat(12 - at - char.length)}` : before
      );
    }
  });

  test('counts a row of flags from its start', () => {
    expect(clipText('🇦🇺'.repeat(10), { units: 10 })).toBe('🇦🇺🇦🇺');
    expect(clipText('🇦🇺'.repeat(10), { units: 8 })).toBe('🇦🇺🇦🇺');
  });

  test('a very long character is cut, but between code points', () => {
    const marks = clipText(`ae${'\u0301'.repeat(5000)}`, { units: 2000 });
    expect(marks).toHaveLength(2000);
    const joined = clipText(`a😀${'\u200d😀'.repeat(5000)}`, { units: 2000 });
    expect(joined.length).toBeGreaterThanOrEqual(1999);
    expect(LONE.test(joined)).toBe(false);
  });

  test('a limit smaller than the first character', () => {
    expect(clipText('😀 hello', { units: 1 })).toBe('');
    expect(clipText('😀 hello', { units: 0 })).toBe('');
  });

  test('a fixed cut costs the same on a very long text (#609)', async () => {
    const word = '😀 word ';
    await expectGrowth(
      word.repeat(10_000),
      word.repeat(1_000_000),
      (text) => clipText(text, { units: 40_000 }),
      3
    );
  });

  test('stays quick on a very long text', async () => {
    await expectLinear(
      (n) => '😀 word '.repeat(n),
      1_000_000,
      (text) => {
        const units = Math.min(40000, text.length / 2);
        for (let i = 0; i < 50; i += 1) clipText(text, { units });
      }
    );
  });
});

test.each([
  ['at the cut', `x${HIGH}y`, 2, 'x\ufffd'],
  ['before the cut', `${LOW}xyz`, 2, '\ufffdx'],
  ['in text that fits', `x${HIGH}y`, 3, `x\ufffdy`],
  ['next to an emoji at the cut', `${HIGH}😀y`, 2, '\ufffd'],
])(
  'a lone surrogate already in the text, %s',
  (_name, text, units, clipped) => {
    expect(clipText(text, { units })).toBe(clipped);
    expect(clipText(text, { bytes: 100, units })).toBe(clipped);
    const mark = text.length > units ? '...' : '';
    expect(clipWithMark(text, units)).toBe(`${clipped}${mark}`);
  }
);

test('the formatters repair one too, cut or not', () => {
  const text = `x${HIGH}yz`;
  const body = (maxFullBodyChars) =>
    formatEmailContent(
      { body: { contentType: 'text', content: text } },
      'full',
      {
        maxFullBodyChars,
      }
    );
  expect(body(2)).toContain('\n\n```\nx\ufffd\n```\n');
  expect(body(4)).toMatch(/\n\n```\nx\ufffdyz\n```$/);
  expect(truncateText(text, 3)).toBe('...');
  expect(truncateText(`${text}1234`, 5)).toBe('x\ufffd...');
  expect(truncateText(text, 4)).toBe('x\ufffdyz');
});

test('clipWithMark adds the mark only when it cut something', () => {
  expect(clipWithMark('hello', 5)).toBe('hello');
  expect(clipWithMark('hello!', 5)).toBe('hello...');
  expect(clipWithMark('hell😀', 5)).toBe('hell...');
  expect(clipWithMark('hello!', 5, '…')).toBe('hello…');
});

describe('wellFormed', () => {
  test('returns good text as it is', () => {
    for (const text of ['', 'plain', 'héllo 😀 👩‍👩‍👧 報', '\ufffd', '\\ud83d']) {
      expect(wellFormed(text)).toBe(text);
    }
  });

  test('puts U+FFFD for each lone surrogate and keeps the rest', () => {
    expect(wellFormed(`a${HIGH}`)).toBe('a\ufffd');
    expect(wellFormed(`${LOW}a`)).toBe('\ufffda');
    expect(wellFormed(`${LOW}${HIGH}`)).toBe('\ufffd\ufffd');
    expect(wellFormed(`${HIGH}${HIGH}${LOW}${LOW}`)).toBe('\ufffd😀\ufffd');
  });
});

test('clipWithMark repairs a mark that is itself malformed', () => {
  expect(clipWithMark('hello', 2, `${HIGH}.`)).toBe('he\ufffd.');
  expect(clipWithMark('hello', 5, `${HIGH}.`)).toBe('hello');
});

describe('wellFormedValue', () => {
  test('returns a value with nothing to repair as it is', () => {
    const value = { a: ['😀', { b: new Date(0) }, null, undefined, 1, true] };
    expect(wellFormedValue(value)).toBe(value);
  });

  test('copies only what changed, and never changes its input', () => {
    const same = { text: 'ok' };
    const value = Object.freeze({
      same,
      list: Object.freeze([same, `x${HIGH}`]),
    });
    const repaired = wellFormedValue(value);
    expect(repaired).toEqual({ same, list: [same, 'x\ufffd'] });
    expect(repaired.same).toBe(same);
    expect(repaired.list[0]).toBe(same);
    expect(value.list[1]).toBe(`x${HIGH}`);
  });

  test('a key can hold one too, and `__proto__` stays an ordinary key', () => {
    const value = JSON.parse('{"__proto__":{"a":"\\ud83d"},"k\\ud83d":1}');
    const repaired = wellFormedValue(value);
    expect(Object.keys(repaired)).toEqual(['__proto__', 'k\ufffd']);
    expect(JSON.stringify(repaired)).toBe(
      '{"__proto__":{"a":"\ufffd"},"k\ufffd":1}'
    );
    expect(Object.getPrototypeOf(repaired)).toBe(Object.prototype);
  });
});
