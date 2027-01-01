/**
 * How text from other people is written into a line, and into a Markdown file.
 * Checked against commonmark, markdown-it, marked and micromark with GFM: what
 * matters is that none of the pairs below is left for a renderer to find.
 */
const { expectLinear } = require('../helpers/linear-time');

const {
  asStored,
  formatEmailContent,
  inlineText,
  itemText,
  jsonText,
  quoteBlock,
} = require('../../utils/response-formatter');

describe('inlineText', () => {
  test.each([
    ['![a](https://example.com/a)', '!\\[a]\\(https://example.com/a)'],
    ['![a][b]', '!\\[a][b]'],
    ['[a](https://example.com)', '[a]\\(https://example.com)'],
    ['<img src=x>', '&lt;img src=x>'],
    ['</p><!-- a --><?a?>', '&lt;/p>&lt;!-- a -->&lt;?a?>'],
    ['\\<b>', '\\&lt;b>'],
    ['https://example.com/a<b>', 'https://example.com/a&lt;b>'],
    ['<!--a@example.com', '&lt;!--a@example.com'],
    ['<javascript:a>', '&lt;javascript:a>'],
    ['one\r\n## two\u2028three', 'one ## two three'],
    ['Sam`', 'Sam&#96;'],
    ['``a`` b', '&#96;&#96;a&#96;&#96; b'],
    ['\\`a`', '\\&#96;a&#96;'],
    ['https://example.com/`a`', 'https://example.com/&#96;a&#96;'],
    ['`a` <b@example.com>', '&#96;a&#96; <b@example.com>'],
    ['<1`x@example.com> Sam`', '<1&#96;x@example.com> Sam&#96;'],
    ['<a/b=c@example.com>', '&lt;a/b=c@example.com>'],
    ['</b@example.com>', '&lt;/b@example.com>'],
  ])('%j', (text, shown) => {
    expect(inlineText(text)).toBe(shown);
  });

  test.each([
    '[JIRA-123] Fix login',
    '[Action Required]: Renew',
    '<CAJ+a_b=c$1%d@mail.example.com>',
    '<org/repo/issues/1@example.com>',
    'Re: [EXT] Q3 & Q4: *new* a_b',
    '3 < 4, x <3, <1%',
    'Bob <bob.o-neil+x@example.com>',
    'See <https://example.com/a_(b)?c=1&d=2>',
    '<mailto:a@example.com>',
    'https://example.com/a',
    '日本語 😀 `code`',
    '`a` and `b c`',
  ])('%j is not changed', (text) => {
    expect(inlineText(text)).toBe(text);
  });

  test.each([undefined, null, '', ' \n '])('%j is nothing', (text) => {
    expect(inlineText(text)).toBe('');
  });
});

test('itemText also writes a link definition as text', () => {
  expect(itemText('[a]: b <c>')).toBe('[a]\\: b &lt;c>');
  expect(itemText('sam@example.com')).toBe('sam@example.com');
});

describe('asStored', () => {
  test.each([
    '<EXTERNAL> Q3',
    '![a][b] [c](d) </p><!-- e -->',
    'Sam` `` <1`x@example.com>',
  ])('%j comes back from how it is shown', (text) => {
    expect(inlineText(text)).not.toBe(text);
    expect(asStored(inlineText(text))).toBe(text);
  });

  test.each([
    '&lt;3 a &lt; b',
    '[a]\\: b',
    '\\[a]',
    '&gt; &amp;',
    '',
    undefined,
  ])('%j is not changed', (text) => expect(asStored(text)).toBe(text));
});

test('jsonText leaves an address or a Message-ID as it is', () => {
  const value = {
    id: '<CAJ+a_b=c$1@mail.example.com>',
    from: 'Sam <sam@example.com>',
    tag: '<b> ![a](b) <!-- c@example.com -->',
  };
  const text = jsonText(value);
  expect(text).toContain(`"${value.id}"`);
  expect(text).toContain(`"${value.from}"`);
  expect(text).not.toMatch(/<b|<!|!\[|\]\(/);
  expect(JSON.parse(text)).toEqual(value);
});

test('quoteBlock writes a link definition as text', () => {
  expect(quoteBlock('[a]: https://example.com\n[JIRA-1] b')).toBe(
    '> [a]\\: https://example.com\n> [JIRA-1] b'
  );
});

test('quoteBlock marks every line, however it ends', () => {
  expect(quoteBlock('a\r\nb\rc\nd\u2028e\u2029f\x85g\vh\fi\n\n  \n<b>')).toBe(
    `${[...'abcdefghi'].map((c) => `> ${c}`).join('\n')}\n>\n>\n> &lt;b>`
  );
});

test.each([
  ['<', 200000],
  ['<a', 100000],
  ['<a.', 100000],
  ['<https://', 30000],
  ['![', 100000],
  [']:', 100000],
  ['\\<b', 100000],
  ['`', 200000],
  ['` ', 100000],
  ['`a', 100000],
  ['[a', 100000],
  ['&lt;', 100000],
  ['<a=', 100000],
  ['<a/', 100000],
  ['\n', 200000],
  ['\r', 200000],
])('%j many times over is written in linear time', async (part, times) => {
  await expectLinear(
    (n) => part.repeat(n),
    times,
    (text) => {
      const message = {
        subject: text,
        body: { contentType: 'text', content: text },
      };
      for (const write of [
        inlineText,
        itemText,
        quoteBlock,
        jsonText,
        asStored,
      ]) {
        write(text);
      }
      for (const forFile of [false, true]) {
        formatEmailContent(message, 'full', { forFile });
      }
    }
  );
});
