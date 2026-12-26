/**
 * The email headers in `read-email` and Markdown exports are a list (#500).
 * They were a table, where no way of writing `\|` inside a code span shows
 * right in marked, remark-gfm and markdown-it: the value was cut off, or
 * gained backslashes. In a list `|` and `\` need no escaping.
 */
const { formatEmailHeaders } = require('../../utils/response-formatter');
const { readCodeSpan } = require('../helpers/markdown-cells');

/** Each header line, read as a Markdown renderer reads it. */
function shownHeaders(headers, includeAll = true) {
  const lines = formatEmailHeaders(headers, includeAll).split('\n');
  const start = lines.indexOf('## Email Headers (Legal/Forensic)');
  return lines
    .slice(start + 1)
    .filter(Boolean)
    .map((line) => {
      expect(line).toMatch(/^- `/);
      const name = readCodeSpan(line.slice(2));
      expect(name.rest).toMatch(/^: /);
      const value = readCodeSpan(name.rest.slice(2));
      expect(value.rest).toBe('');
      return [name.shown, value.shown];
    });
}

const AWKWARD = [
  ['a pipe', 'a | b'],
  ['an escaped pipe', 'x\\| INJECTED'],
  ['two backslashes and a pipe', 'x\\\\| INJECTED'],
  ['three backslashes and a pipe', 'x\\\\\\| INJECTED'],
  ['a trailing backslash', 'C:\\mail\\'],
  ['trailing backslashes', 'x\\\\\\'],
  ['a trailing escaped pipe', 'x\\|'],
  ['only a pipe', '|'],
  ['backticks', 'a `b` c'],
  ['runs of backticks', '``` a `` b ` | c'],
  ['a backtick after a backslash', 'a \\` | b'],
  ['HTML and entities', '<b>x</b> &#124; &amp; <!--'],
  ['Markdown', '**x** [a](http://x) _y_ - z'],
];

describe('email headers list', () => {
  test.each(AWKWARD)('a value with %s is shown in full', (_label, value) => {
    expect(
      shownHeaders([
        { name: 'Received-SPF', value },
        { name: 'X-Last', value: 'end' },
      ])
    ).toEqual([
      ['Received-SPF', value],
      ['X-Last', 'end'],
    ]);
  });

  test.each(AWKWARD)('a name with %s is shown in full', (_label, name) => {
    expect(shownHeaders([{ name, value: 'v' }])).toEqual([[name, 'v']]);
  });

  test.each([
    ['\\|', 'x\\| INJECTED'],
    ['a newline', 'a\n- `X-Fake`: `spoofed`'],
  ])('the short list keeps %s too', (_label, value) => {
    expect(shownHeaders([{ name: 'DMARC', value }], false)).toEqual([
      ['DMARC', value.replaceAll('\n', ' ')],
    ]);
  });

  test('a line break in a name or value cannot start a new line', () => {
    expect(
      shownHeaders([
        { name: 'X-A\r\n# Title', value: 'a\r\n\t`b`\n\n## Forged\u2028| c' },
      ])
    ).toEqual([['X-A # Title', 'a `b` ## Forged | c']]);
  });

  test('a cut value still closes its code span', () => {
    const value = `${'x'.repeat(50)}\\|\`\`\`${'y'.repeat(50)}`;
    expect(shownHeaders([{ name: 'DMARC', value }], false)).toEqual([
      ['DMARC', `${value.slice(0, 57)}...`],
    ]);
  });

  test.each([[''], ['  \r\n '], [null], [undefined]])(
    'an empty value (%j) says so',
    (value) => {
      expect(
        formatEmailHeaders([{ name: 'X-MS-Has-Attach', value }], true)
      ).toContain('\n- `X-MS-Has-Attach`: (empty)\n');
    }
  );
});
