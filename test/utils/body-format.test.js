/**
 * Guessing whether a body is HTML when `bodyFormat` is left out, and plain
 * text in a calendar event, which is always sent as HTML (#404).
 */
const { expectLinear } = require('../helpers/linear-time');

const {
  bodyFormatOf,
  bodyFormatLabel,
  detectBodyFormat,
  textToHtml,
} = require('../../utils/body-format');

describe('detectBodyFormat: HTML', () => {
  test.each([
    // Sent as text up to v3.14.4, so the tags showed
    '<u>due Friday</u>',
    '<font color="red">Late</font>',
    '<blockquote>Quoted</blockquote>',
    'Part one<hr>Part two',
    '<pre>a  b</pre>',
    'Run <code>npm test</code>.',
    'Was <s>$10</s> $8',
    '10 m<sup>2</sup>',
    '<!DOCTYPE html>\nHello',
    // Already sent as HTML
    '<html><body><p>Hi</p></body></html>',
    '<div>Hi</div>',
    '<p>Hi Ann</p><p>Thanks</p>',
    'Hi<br>there',
    'Hi<br/>there',
    'Hi<br />there',
    'Hi<BR CLEAR="all">there',
    '<h2>Agenda</h2>',
    '<ul><li>One</li></ul>',
    '<table border="1"><tr><td nowrap>1</td></tr></table>',
    '<b>Hi</b>',
    'a<b>bold</b>c',
    '<P STYLE="color:red">Hi</P>',
    '<a href="https://example.com/?a=1&b=2">Link</a>',
    "<a target=_blank href='https://example.com'>Link</a>",
    '<img src=cid:logo>',
    '<p\n class="x"\n>Hi</p>',
    '<span title="a > b">Hi</span>',
    // End tags HTML lets an author leave out
    '<p>One<p>Two',
    'Hi Ann,<p>Thanks',
    'Hi John<p>Thanks<p>Regards',
    'Agenda<li>One<li>Two',
    'Total 5<div>Regards',
    '<ul><li>One<li>Two',
    // One real tag among things that only look like tags
    'Mail <ann@example.com> <strong>today</strong>',
    'if a<b then <br> stop',
  ])('%j', (body) => {
    expect(detectBodyFormat(body)).toBe('html');
  });
});

describe('detectBodyFormat: text', () => {
  test.each([
    '',
    'Hi Ann,\n\nSee you Friday.\n\nNathan',
    // Sent as HTML up to v3.14.4, so part of the text disappeared
    'if a<b then stop',
    'if a<b then c>d',
    'if a<b and b>c',
    'if (i<p && p>0)',
    'x<b>y',
    'Vec<i>',
    'List<P>',
    'Map<A, List<B>>',
    'Mail <b@example.com> or <p.smith@example.com>',
    'Use the <b> tag',
    'DROP TABLE <table>',
    'unfinished <p',
    'unfinished <a href="https://example.com',
    // Always text
    'x < y > z',
    '1 < 2',
    'I <3 this',
    '<name@example.com>',
    'Ann <ann@example.com>, Bob <bob@example.com>',
    '<https://example.com/path>',
    'List<String> names = new ArrayList<>();',
    'Map<String, Integer>',
    'Dear <your name>, on <date> at <time>',
    'Ask <HR> or <IT>',
    '<your code> <address> <title>',
    '<note><to>Ann</to><heading>Hi</heading></note>',
    '<title>Report</title>',
    '<o:p></o:p>',
    '</p>',
    'Tom &amp; Jerry',
    '**bold** and - a list',
    '<',
    '<<<>>>',
  ])('%j', (body) => {
    expect(detectBodyFormat(body)).toBe('text');
  });
});

describe('detectBodyFormat: long input takes linear time', () => {
  test.each([
    ['<', (n) => '<'.repeat(n)],
    ['<b', (n) => '<b'.repeat(n)],
    ['<b>', (n) => '<b>'.repeat(n)],
    ['<a ', (n) => '<a '.repeat(n)],
    ['one tag, many spaces', (n) => `<a ${' '.repeat(n)}`],
    ['one tag, many names', (n) => `<a${' hidden'.repeat(n)}`],
    ['one tag, many values', (n) => `<a${' x="y"'.repeat(n)}`],
    ['open quotes', (n) => '<a x="'.repeat(n)],
    ['mixed quotes', (n) => `<a x=" y='`.repeat(n)],
    ['quotes and names', (n) => ' x=" <a'.repeat(n)],
    ['spaces around =', (n) => `<a x${' '.repeat(n)}=${' '.repeat(n)}`],
    ['a long name', (n) => `<${'b'.repeat(n)}`],
    ['close tags', (n) => '</b'.repeat(n)],
  ])('%s', async (_label, make) => {
    expect(await expectLinear(make, 200000, detectBodyFormat)).toBe('text');
  });
});

describe('bodyFormatOf', () => {
  test('bodyFormat wins over the tags', () => {
    expect(bodyFormatOf('<b>x</b>', 'text')).toEqual({
      format: 'text',
      guessed: false,
    });
    expect(bodyFormatOf('x', 'html')).toEqual({
      format: 'html',
      guessed: false,
    });
  });

  test('the label says when it was guessed', () => {
    expect(bodyFormatLabel(bodyFormatOf('x', 'html'))).toBe('html');
    expect(bodyFormatLabel(bodyFormatOf('<b>x</b>'))).toMatch(
      /^html \(guessed.*bodyFormat/
    );
    // Nothing to guess about
    expect(bodyFormatLabel(bodyFormatOf(''))).toBe('text');
  });
});

describe('textToHtml', () => {
  test.each([
    ['one\ntwo\r\nthree\rfour', 'one<br>two<br>three<br>four'],
    ['a\n\nb', 'a<br><br>b'],
    [
      'a < b && c > d <b>x</b> &amp;',
      'a &lt; b &amp;&amp; c &gt; d &lt;b&gt;x&lt;/b&gt; &amp;amp;',
    ],
    ['a b', 'a b'],
    ['- one\n   - two', '- one<br>&nbsp;&nbsp; - two'],
    ['\tx', '&nbsp;&nbsp;&nbsp; x'],
    ['Say "hi"', 'Say "hi"'],
    ['', ''],
  ])('%j', (text, html) => {
    expect(textToHtml(text)).toBe(html);
  });
});
