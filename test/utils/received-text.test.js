/**
 * How text from other people is written into a line, and into a Markdown file.
 * Checked against commonmark, markdown-it, marked and micromark with GFM: what
 * matters is that none of the pairs below is left for a renderer to find.
 */
const {
  formatEmailContent,
  inlineText,
  quoteBlock,
} = require('../../utils/response-formatter');

describe('inlineText', () => {
  test.each([
    ['![a](https://example.com/a)', '!\\[a]\\(https://example.com/a)'],
    ['![a][b]', '!\\[a][b]'],
    ['[a](https://example.com)', '[a]\\(https://example.com)'],
    ['[a]: https://example.com', '[a]\\: https://example.com'],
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
  ])('%j', (text, shown) => {
    expect(inlineText(text)).toBe(shown);
  });

  test.each([
    '[JIRA-123] Fix login',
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
  ['\n', 200000],
  ['\r', 200000],
])('%j many times over is written in linear time', (part, times) => {
  const text = part.repeat(times);
  const message = {
    subject: text,
    body: { contentType: 'text', content: text },
  };
  const started = Date.now();
  for (const write of [inlineText, quoteBlock]) write(text);
  for (const forFile of [false, true]) {
    formatEmailContent(message, 'full', { forFile });
  }
  expect(Date.now() - started).toBeLessThan(1000);
});
