const {
  formatEmailsAsCSV,
  escapeCSV,
  stripZeroWidth,
  formatEmailContent,
  formatEmailList,
  stripHtml,
  VERBOSITY,
  DEFAULT_LIMITS,
  countOf,
} = require('../../utils/response-formatter');
const { bodyOf } = require('../helpers/markdown-cells');

describe('countOf (#376)', () => {
  test('singular for one, plural otherwise', () => {
    expect(countOf(1, 'event')).toBe('1 event');
    expect(countOf(0, 'event')).toBe('0 events');
    expect(countOf(2, 'inbox rule')).toBe('2 inbox rules');
  });
});

describe('stripHtml (CodeQL js/double-escaping, js/incomplete-multi-character-sanitization)', () => {
  test('decodes each entity exactly once', () => {
    expect(stripHtml('<p>&amp;lt;b&amp;gt; &amp;amp;</p>')).toBe(
      '&lt;b&gt; &amp;'
    );
  });

  test('decodes the common entities', () => {
    expect(stripHtml('a&nbsp;&lt;b&gt;&quot;c&quot;&#39;d&#39; &amp; e')).toBe(
      'a <b>"c"\'d\' & e'
    );
  });

  test.each([
    '<scr<script>ipt>alert(1)</script>',
    '<<<b>script>x',
    '<<script>script>alert(1)<</script>/script>',
    '<img src=x onerror=alert(1)//',
    '<!-- <script> -->x',
  ])('leaves no markup behind for %j', (html) => {
    const text = stripHtml(html);
    expect(text).not.toMatch(/<\/?[a-z!]/i);
  });

  test('deeply nested angle brackets are handled in linear time', () => {
    const n = 20000;
    const html = `${'<'.repeat(n)}x${'>'.repeat(n)}`;
    const started = Date.now();
    const text = stripHtml(html);
    expect(Date.now() - started).toBeLessThan(500);
    expect(text).toBe('<'.repeat(n - 1) + '>'.repeat(n - 1));
  });

  test('many unterminated tags are handled in linear time', () => {
    const html = '<a'.repeat(50000);
    const started = Date.now();
    const text = stripHtml(html);
    expect(Date.now() - started).toBeLessThan(500);
    expect(text).toBe('a'.repeat(50000));
  });

  test('keeps line breaks from <br> and </p>', () => {
    expect(stripHtml('one<br>two<br/>three</p>four')).toBe(
      'one\ntwo\nthree\n\nfour'
    );
  });

  test('empty input returns an empty string', () => {
    expect(stripHtml('')).toBe('');
    expect(stripHtml(null)).toBe('');
  });
});

describe('stripZeroWidth (F-16)', () => {
  it('removes Unicode zero-width characters', () => {
    const dirty = `Hello\u200B\u200C\u200D\u200E\u200F\uFEFFworld`;
    expect(stripZeroWidth(dirty)).toBe('Helloworld');
  });

  it('removes word-joiner U+2060', () => {
    expect(stripZeroWidth(`a\u2060b`)).toBe('ab');
  });

  it('removes HTML decimal entity equivalents (HTML bodies)', () => {
    const dirty = 'a&#8203;&#8204;&#8205;&#8206;&#8207;&#8288;&#65279;b';
    expect(stripHtml(dirty)).toBe('ab');
  });

  it('removes HTML named entity equivalents (HTML bodies)', () => {
    const dirty = 'a&zwj;&zwnj;&lrm;&rlm;b';
    expect(stripHtml(dirty)).toBe('ab');
  });

  it('leaves entity text alone: plain text is not HTML', () => {
    expect(stripZeroWidth('a&#8203;&shy;&#160;b')).toBe('a&#8203;&shy;&#160;b');
  });

  it('returns input unchanged when no zero-widths present', () => {
    expect(stripZeroWidth('plain text')).toBe('plain text');
  });

  it('handles empty/falsy input', () => {
    expect(stripZeroWidth('')).toBe('');
    expect(stripZeroWidth(null)).toBe(null);
  });

  it('strips hundreds of repetitions in one pass', () => {
    const dirty = `${'\u200B'.repeat(500)}real content${'\uFEFF'.repeat(500)}`;
    expect(stripZeroWidth(dirty)).toBe('real content');
  });
});

describe('formatEmailContent body cleanup (F-16 integration)', () => {
  it('strips zero-width chars from body output', () => {
    const email = {
      subject: 'Test',
      from: { emailAddress: { address: 'a@example.com', name: 'A' } },
      receivedDateTime: '2026-05-05T12:00:00Z',
      body: {
        contentType: 'text',
        content: '\u200B\u200B\u200BHello world\uFEFF',
      },
    };
    const result = formatEmailContent(email, VERBOSITY.STANDARD);
    expect(result).toContain('Hello world');
    expect(result).not.toContain('\u200B');
    expect(result).not.toContain('\uFEFF');
  });
});

// #370: newsletter preheaders pad with runs of invisible characters (U+034F
// combining grapheme joiner, U+00AD soft hyphen, zero-width characters),
// often spaced out and as HTML entities. They must not use up the body budget.
describe('invisible preheader padding (#370)', () => {
  const email = (contentType, content) => ({
    id: 'AAMk-news-1',
    subject: 'Newsletter',
    from: { emailAddress: { address: 'news@example.com', name: 'News' } },
    receivedDateTime: '2026-11-02T12:00:00Z',
    body: { contentType, content },
  });
  const PADDING_CHARS = /[\u00AD\u200B-\u200F\u2060\uFEFF]|\u034F/;

  it('removes Substack-style padding from an HTML body', () => {
    const html = `<div style="display:none">This week in review${'\u034F \u200C '.repeat(300)}</div><p>Real content here.</p>`;
    const body = bodyOf(formatEmailContent(email('html', html)));

    expect(body).toContain('This week in review');
    expect(body).toContain('Real content here.');
    expect(body).not.toMatch(PADDING_CHARS);
    expect(body).not.toMatch(/ {2,}/);
    expect(body.length).toBeLessThan(60);
  });

  it('removes padding written as HTML entities', () => {
    const html = `<p>Preview text${'&#847;&zwnj;&nbsp;&#8199;&shy;&#x34F;&#xAD; '.repeat(150)}</p><p>Body.</p>`;
    const body = bodyOf(formatEmailContent(email('html', html)));

    expect(body).toContain('Preview text');
    expect(body).toContain('Body.');
    expect(body).not.toContain('&#');
    expect(body).not.toContain('&shy;');
    expect(body).not.toMatch(PADDING_CHARS);
    expect(body.length).toBeLessThan(40);
  });

  it('removes padding before the 2,000-character cap is applied', () => {
    const content = 'word '.repeat(300).trim(); // 1,499 characters
    const html = `<p>Preheader${'\u034F\u00AD\u200C\u00A0'.repeat(600)}</p><p>${content}</p>`;
    const result = formatEmailContent(email('html', html));

    expect(result).toContain(content);
    expect(result).not.toContain('truncated');
  });

  it('removes padding from a plain-text body too', () => {
    const text = `Preheader${'\u034F \u00AD '.repeat(400)}\n\nHello reader.`;
    const body = bodyOf(formatEmailContent(email('text', text)));

    expect(body).toBe('Preheader\n\nHello reader.');
  });

  it('removes padding from bodyPreview at minimal verbosity', () => {
    const result = formatEmailContent(
      {
        ...email('html', '<p>x</p>'),
        bodyPreview: `Preview${'\u034F \u200C '.repeat(60)}`,
      },
      VERBOSITY.MINIMAL
    );
    expect(bodyOf(result)).toBe(
      'Preview\n\n_(Preview only: `outputVerbosity: standard` shows the body)_'
    );
  });

  it('leaves no long blank runs where padding filled whole lines', () => {
    const text = `First\n${'\u034F\u200C \n'.repeat(50)}Second`;
    const body = bodyOf(formatEmailContent(email('text', text)));

    expect(body).toBe('First\n\nSecond');
  });

  it('tidies padded lines in a CRLF plain-text body', () => {
    const text = `First\r\n${'\u034F\u200C \r\n'.repeat(50)}Second\r\n`;
    const body = bodyOf(formatEmailContent(email('text', text)));

    expect(body).toBe('First\n\nSecond');
  });

  it('keeps words apart where the padding stood between them', () => {
    expect(stripZeroWidth('one\u034F \u200C \u034F two')).toBe('one two');
    expect(stripZeroWidth('one \u034F\u200C\u034F two')).toBe('one two');
    expect(stripZeroWidth('one\u034F\u200C\u034Ftwo')).toBe('onetwo');
  });

  it('removes soft hyphens and lone combining grapheme joiners around spaces', () => {
    expect(stripZeroWidth('super\u00ADcali')).toBe('supercali');
    expect(stripZeroWidth('a \u034F b')).toBe('a  b');
  });

  it.each([
    ['family emoji (ZWJ sequence)', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'],
    ['heart on fire (VS16 + ZWJ)', '❤\uFE0F\u200D\u{1F525}'],
    ['skin-tone ZWJ sequence', '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}'],
    ['Persian ZWNJ', 'می\u200Cخواهم'],
    ['Devanagari ZWJ after virama', 'क्\u200Dष'],
  ])('keeps a joiner that is part of the text: %s', (_label, text) => {
    expect(stripZeroWidth(text)).toBe(text);
    expect(bodyOf(formatEmailContent(email('text', `See ${text} here`)))).toBe(
      `See ${text} here`
    );
  });

  it('keeps plain-text alignment that has no padding in it', () => {
    const text = 'Name:    Alice\nRole:    Engineer\n\n    indented line';
    expect(bodyOf(formatEmailContent(email('text', text)))).toBe(text);
  });

  it('cleans the HTML-to-text step itself (conversation exports use it)', () => {
    expect(
      stripHtml(`<p>Hi${'\u034F \u200C '.repeat(50)}</p><p>there</p>`)
    ).toBe('Hi\n\nthere');
  });

  it('handles long runs of spaces and padding in linear time', () => {
    const spaces = `a${' '.repeat(200000)}b`;
    const padding = `a${'\u034F '.repeat(100000)}b`;
    const mixed = `a${'\u034F'.repeat(50000)}${' '.repeat(50000)}b`;
    const started = Date.now();
    expect(stripZeroWidth(spaces)).toBe(spaces);
    expect(stripZeroWidth(padding)).toBe('a b');
    expect(stripZeroWidth(mixed)).toBe('a b');
    expect(Date.now() - started).toBeLessThan(500);
  });
});

// #370 review follow-ups.
describe('body cleanup edge cases (#370 review)', () => {
  const email = (contentType, content, extra = {}) => ({
    id: 'AAMk-news-2',
    subject: 'Newsletter',
    from: { emailAddress: { address: 'news@example.com', name: 'News' } },
    receivedDateTime: '2026-11-02T12:00:00Z',
    body: { contentType, content },
    ...extra,
  });

  it('decodes entities once: an escaped entity stays as text', () => {
    expect(stripHtml('<p>Type &amp;#8203; or &amp;shy; to pad</p>')).toBe(
      'Type &#8203; or &shy; to pad'
    );
  });

  it('does not decode entities in a plain-text body', () => {
    const text = 'Use &#160; and &shy; and &#8203; in HTML.';
    expect(bodyOf(formatEmailContent(email('text', text)))).toBe(text);
  });

  it('keeps the indent of an indented first line in a plain-text body', () => {
    const text = '\n\n    indented first line\n  second\n\n';
    expect(bodyOf(formatEmailContent(email('text', text)))).toBe(
      '    indented first line\n  second'
    );
  });

  it.each([
    ['an HTML body', email('html', `<p>\u034F \u200C \u034F </p>`)],
    ['a plain-text body', email('text', '\u034F\u00AD\u200B')],
    ['an empty body', email('text', '')],
    [
      'no body, padding-only bodyPreview',
      { ...email('text', ''), body: undefined, bodyPreview: '\u034F \u200C ' },
    ],
  ])('shows "No content" for %s that is all padding', (_label, msg) => {
    expect(bodyOf(formatEmailContent(msg))).toBe('No content');
  });

  it('keeps the minimal-verbosity placeholder for a padding-only preview', () => {
    const result = formatEmailContent(
      email('text', 'x', { bodyPreview: '\u034F \u200C \u034F' }),
      VERBOSITY.MINIMAL
    );
    expect(bodyOf(result)).toBe('_(Body omitted at minimal verbosity)_');
  });

  it.each([
    ['Malayalam chillu (virama + ZWJ) before a space', 'അവന്\u200D വന്നു'],
    ['Malayalam chillu at the end', 'അവന്\u200D'],
    ['Devanagari ZWNJ after virama before a space', 'क्\u200C ष'],
  ])('keeps a joiner that follows a virama: %s', (_label, text) => {
    expect(stripZeroWidth(text)).toBe(text);
    expect(bodyOf(formatEmailContent(email('text', text)))).toBe(text);
  });

  it('still removes padding runs after a combining mark', () => {
    expect(stripZeroWidth('e\u0301\u200C \u034F\u200C next')).toBe(
      'e\u0301 next'
    );
    expect(stripZeroWidth('word \u200C next')).toBe('word  next');
  });

  it('cleans the bodyPreview in a full-verbosity list', () => {
    const msg = email('html', '<p>x</p>', {
      bodyPreview: `Preview\u034F \u200C \u034F \u200C text`,
    });
    const result = formatEmailList([msg], 'inbox', VERBOSITY.FULL);
    expect(result).toContain('> Preview text');
    expect(result).not.toMatch(/[\u200B-\u200F]|\u034F/);
  });

  it('tidies blank lines in linear time', () => {
    const text = `${'          x\n'.repeat(100000)}`;
    const started = Date.now();
    const body = bodyOf(
      formatEmailContent(email('text', text), VERBOSITY.FULL)
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(body.startsWith('          x\n')).toBe(true);
  });
});

// #279: result hints name only parameters that exist, and the full body is
// capped so one message can't flood the client.
describe('result hints (#279)', () => {
  const longEmail = (length) => ({
    id: 'AAMk-msg-1',
    subject: 'Long',
    from: { emailAddress: { address: 'a@example.com', name: 'A' } },
    receivedDateTime: '2026-05-05T12:00:00Z',
    body: { contentType: 'text', content: 'x'.repeat(length) },
  });

  it('caps a full body at 40,000 characters', () => {
    expect(DEFAULT_LIMITS.maxFullBodyChars).toBe(40000);
  });

  it('points a standard-verbosity truncation at outputVerbosity=full', () => {
    const result = formatEmailContent(longEmail(5000), VERBOSITY.STANDARD);
    expect(result).not.toContain('includeFullBody');
    expect(result).toContain('truncated at 2,000 of 5,000 characters');
    expect(result).toMatch(/read-email with id=`AAMk-msg-1`/);
    expect(result).toContain('outputVerbosity=full');
  });

  it('carries the shared mailbox into the hint', () => {
    const result = formatEmailContent(longEmail(5000), VERBOSITY.STANDARD, {
      sharedMailbox: 'team@example.com',
    });
    expect(result).toContain('sharedMailbox=team@example.com');
  });

  it('mentions export too when the body is over the full cap', () => {
    const result = formatEmailContent(longEmail(60000), VERBOSITY.STANDARD);
    expect(result).toContain('outputVerbosity=full');
    expect(result).toMatch(/export with target=message/);
  });

  it('leaves a full body whole unless a cap is asked for', () => {
    const result = formatEmailContent(longEmail(60000), VERBOSITY.FULL);
    expect(result).toContain('x'.repeat(60000));
    expect(result).not.toContain('truncated');
  });

  it('truncates a full body at the cap and says how to get the rest', () => {
    const result = formatEmailContent(longEmail(60000), VERBOSITY.FULL, {
      maxFullBodyChars: DEFAULT_LIMITS.maxFullBodyChars,
    });
    expect(result).toContain('x'.repeat(40000));
    expect(result).not.toContain('x'.repeat(40001));
    expect(result).toContain('truncated at 40,000 of 60,000 characters');
    expect(result).toMatch(
      /export with target=message, id=`AAMk-msg-1` and format=markdown/
    );
  });

  it('does not truncate a full body under the cap', () => {
    const result = formatEmailContent(longEmail(39000), VERBOSITY.FULL, {
      maxFullBodyChars: DEFAULT_LIMITS.maxFullBodyChars,
    });
    expect(result).not.toContain('truncated');
  });

  it('describes how to see more emails without a nextPageToken', () => {
    const emails = [longEmail(10)];
    const result = formatEmailList(emails, 'inbox', VERBOSITY.STANDARD, {
      hasMore: true,
      nextPageToken: 'abc',
    });
    expect(result).not.toMatch(/nextPageToken/);
    expect(result).toContain('`count`');
    expect(result).toContain('`receivedBefore`');
  });
});

// ──────────────────────────────────────────────────
// escapeCSV
// ──────────────────────────────────────────────────
describe('escapeCSV', () => {
  it('returns empty string for null and undefined', () => {
    expect(escapeCSV(null)).toBe('');
    expect(escapeCSV(undefined)).toBe('');
  });

  it('returns plain value unchanged when no special chars', () => {
    expect(escapeCSV('hello')).toBe('hello');
  });

  it('wraps value in quotes when it contains a comma', () => {
    expect(escapeCSV('Smith, John')).toBe('"Smith, John"');
  });

  it('wraps value in quotes and escapes inner quotes', () => {
    expect(escapeCSV('say "hello"')).toBe('"say ""hello"""');
  });

  it('wraps value in quotes when it contains a \n and \r', () => {
    expect(escapeCSV('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCSV('line1\rline2')).toBe('"line1\rline2"');
  });

  it('prefixes with single-quote when value starts with a tab character', () => {
    expect(escapeCSV('\t=formula')).toBe('"\'\t\'=formula"');
  });

  it('prefixes with single-quote when value starts with a newline character', () => {
    expect(escapeCSV('\n=formula')).toBe('"\'\n\'=formula"');
  });

  it('does not double-protect a safe value that happens to contain =', () => {
    // '=' not at start — should not be formula-protected
    expect(escapeCSV('a=b')).toBe('a=b');
  });

  // CSV injection protection
  it('prefixes with single-quote when value starts with formulaChar', () => {
    const result = escapeCSV('=CMD("cmd","/C calc")');
    const plusPrefixResult = escapeCSV('+1234');
    const minusPrefixResult = escapeCSV('-SUM(A1)');
    const atPrefixResult = escapeCSV('@SUM(1+1)');

    expect(result).toBe(`"'=CMD(""cmd"",""/C calc"")"`);
    expect(plusPrefixResult).toBe(`"'+1234"`);
    expect(minusPrefixResult).toBe(`"'-SUM(A1)"`);
    expect(atPrefixResult).toBe(`"'@SUM(1+1)"`);
  });
});

// ──────────────────────────────────────────────────
// formatEmailsAsCSV
// ──────────────────────────────────────────────────
describe('formatEmailsAsCSV', () => {
  const baseEmail = {
    id: 'email-1',
    subject: 'Hello World',
    from: { emailAddress: { name: 'John Doe', address: 'john@example.com' } },
    toRecipients: [
      { emailAddress: { name: 'Jane', address: 'jane@example.com' } },
    ],
    ccRecipients: [],
    receivedDateTime: '2024-01-15T10:00:00Z',
    isRead: false,
    importance: 'normal',
    hasAttachments: false,
  };

  it('returns a header row as the first line', () => {
    const csv = formatEmailsAsCSV(baseEmail);
    const firstLine = csv.split('\n')[0];

    expect(firstLine).toBe(
      'id,subject,from,to,cc,receivedDateTime,isRead,importance,hasAttachments'
    );
  });

  it('exports a single email object (not array)', () => {
    const csv = formatEmailsAsCSV(baseEmail);
    const lines = csv.split('\n');

    expect(lines).toHaveLength(2); // header + 1 data row
  });

  it('exports an array of emails with one row per email', () => {
    const email2 = {
      ...baseEmail,
      id: 'email-2',
      subject: 'Second Email',
      from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
    };
    const csv = formatEmailsAsCSV([baseEmail, email2]);
    const lines = csv.split('\n');

    expect(lines).toHaveLength(3); // header + 2 rows
  });

  it('includes the correct field values in a data row', () => {
    const csv = formatEmailsAsCSV(baseEmail);
    const dataRow = csv.split('\n')[1];

    expect(dataRow).toContain('email-1');
    expect(dataRow).toContain('Hello World');
    expect(dataRow).toContain('john@example.com');
    expect(dataRow).toContain('false');
    expect(dataRow).toContain('normal');
  });

  describe('CSV escaping', () => {
    it('escapes commas in the subject field', () => {
      const email = { ...baseEmail, subject: 'Hello, World' };
      const csv = formatEmailsAsCSV(email);
      const dataRow = csv.split('\n')[1];

      expect(dataRow).toContain('"Hello, World"');
    });

    it('escapes double-quotes in sender name', () => {
      const email = {
        ...baseEmail,
        from: {
          emailAddress: {
            name: 'O\'Brien, "The Boss"',
            address: 'ob@example.com',
          },
        },
      };
      const csv = formatEmailsAsCSV(email);
      expect(csv).toContain('""The Boss""');
    });
  });

  describe('CSV injection protection', () => {
    it('protects against CSV injection in subject', () => {
      const email = {
        ...baseEmail,
        subject: '=HYPERLINK("http://evil.com","Click")',
      };
      const csv = formatEmailsAsCSV(email);
      expect(csv).toContain("'=HYPERLINK");
    });

    it('protects against CSV injection starting with +', () => {
      const email = { ...baseEmail, subject: '+cmd|/C calc' };
      const csv = formatEmailsAsCSV(email);
      expect(csv).toContain("'+cmd");
    });

    it('protects against CSV injection starting with -', () => {
      const email = { ...baseEmail, subject: '-2+3+cmd|' };
      const csv = formatEmailsAsCSV(email);
      expect(csv).toContain("'-2");
    });

    it('protects against CSV injection starting with @', () => {
      const email = { ...baseEmail, subject: '@SUM(1+1)*cmd|/C' };
      const csv = formatEmailsAsCSV(email);
      expect(csv).toContain("'@SUM");
    });
  });

  it('handles isRead=false and hasAttachments=false as explicit false strings', () => {
    const csv = formatEmailsAsCSV({
      ...baseEmail,
      isRead: false,
      hasAttachments: false,
    });

    expect(csv).toContain('false');

    const matches = csv.match(/false/g) || [];

    expect(matches).toHaveLength(2); // for both columns
  });

  it('handles isRead=true and hasAttachments=true', () => {
    const csv = formatEmailsAsCSV({
      ...baseEmail,
      isRead: true,
      hasAttachments: true,
    });

    expect(csv).toContain('true');

    const matches = csv.match(/true/g) || [];

    expect(matches).toHaveLength(2);
  });

  describe('missing/empty field handling', () => {
    it('handles missing from field gracefully', () => {
      const email = { ...baseEmail, from: undefined };
      const dataRow = formatEmailsAsCSV(email).split('\n')[1];

      expect(dataRow).toContain('Unknown'); // formatEmailAddress fallback
    });

    it('handles null/undefined subject gracefully', () => {
      const email = { ...baseEmail, subject: null };
      const fields = formatEmailsAsCSV(email).split('\n')[1].split(',');

      expect(fields[1]).toBe(''); // `subject` column is empty
    });

    it('handles missing toRecipients gracefully', () => {
      const email = { ...baseEmail, toRecipients: undefined };
      const fields = formatEmailsAsCSV(email).split('\n')[1].split(',');

      expect(fields[3]).toBe(''); // `to` column is empty
    });

    it('handles empty toRecipients and ccRecipients arrays', () => {
      const email = { ...baseEmail, toRecipients: [], ccRecipients: [] };
      const fields = formatEmailsAsCSV(email).split('\n')[1].split(',');

      expect(fields[3]).toBe(''); // `to` column is empty
      expect(fields[4]).toBe(''); // `cc` column is empty
    });

    it('handles null isRead and hasAttachments as empty strings', () => {
      const email = { ...baseEmail, isRead: null, hasAttachments: null };
      const fields = formatEmailsAsCSV(email).split('\n')[1].split(',');

      expect(fields[6]).toBe(''); // `isRead` column is empty
      expect(fields[8]).toBe(''); // `hasAttachments` column is empty
    });
  });
});

// #414: marketing mail hides CSS in comments, MSO conditionals and <head>;
// none of it is body text, and it used to fill the 2,000-character budget.
describe('stripHtml drops non-content markup (#414)', () => {
  const CSS_LINES = Array.from(
    { length: 28 },
    (_, n) => `  .col-${n} { width: ${n}px !important; color: #333; }`
  ).join('\n');

  const email = (content) => ({
    id: 'AAMk-promo-1',
    subject: 'Spring sale',
    from: { emailAddress: { address: 'deals@example.com', name: 'Deals' } },
    receivedDateTime: '2026-11-17T09:00:00Z',
    body: { contentType: 'html', content },
  });

  it('drops a <style> block inside a comment (the live-test case)', () => {
    const html = `<html><head><!--\n<style type="text/css">\n${CSS_LINES}\n</style>\n--></head><body><p>Hello Nathan,</p><p>Our spring sale starts today.</p></body></html>`;
    expect(stripHtml(html)).toBe(
      'Hello Nathan,\n\nOur spring sale starts today.'
    );
  });

  it('keeps the whole body inside the 2,000-character budget', () => {
    const text = 'Sale details. '.repeat(100).trim();
    const html = `<html><head><!-- <style>\n${CSS_LINES.repeat(3)}\n</style> --></head><body><p>${text}</p></body></html>`;
    const body = bodyOf(formatEmailContent(email(html)));
    expect(body).toBe(text);
    expect(body).not.toContain('{');
  });

  it('drops MSO conditional comments and what they wrap', () => {
    const html = [
      '<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office">',
      '<head><meta charset="utf-8"><title>Spring sale</title>',
      '<!--[if mso]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->',
      '<!--[if gte mso 9]><style>table {border-collapse: collapse;} .mso-hide {display:none}</style><![endif]-->',
      '</head><body>',
      '<!--[if mso]><table role="presentation"><tr><td>Outlook-only fallback copy</td></tr></table><![endif]-->',
      '<!--[if !mso]><!--><div>Shown everywhere but Outlook</div><!--<![endif]-->',
      '<![if !mso]><p>Downlevel-revealed text</p><![endif]>',
      '<p>Main copy</p></body></html>',
    ].join('\n');
    expect(stripHtml(html)).toBe(
      'Shown everywhere but Outlook\nDownlevel-revealed text\n\nMain copy'
    );
  });

  it('drops <style> with media queries, <script>, <title> and <head>, any case', () => {
    const html = `<HEAD><TITLE>Promo</TITLE><meta name="viewport" content="width=device-width"></HEAD>
<STYLE type="text/css">
@media only screen and (max-width: 600px) {
  .wrapper { width: 100% !important; }
  .hide-mobile { display: none !important; max-height: 0; }
}
@media (prefers-color-scheme: dark) { body { background: #000 } }
</STYLE>
<script type="application/ld+json">{"@context":"http://schema.org","@type":"EmailMessage"}</script>
<p>Hi there</p><style>.late{color:red}</style ><p>Bye</p>`;
    expect(stripHtml(html)).toBe('Hi there\n\nBye');
  });

  it('does not treat look-alike tag names as hidden elements', () => {
    // <header> and <p> are blocks (N1), so each starts a line.
    expect(stripHtml('<styles>kept</styles><header>Top</header><p>x</p>')).toBe(
      'kept\nTop\nx'
    );
  });

  it('keeps text between comments and in the body around them', () => {
    expect(stripHtml('<p>Hello<!-- tracking -->World</p><!---->!')).toBe(
      'HelloWorld\n\n!'
    );
    expect(stripHtml('a<!-->b<!--->c')).toBe('abc');
  });

  it('drops a comment that comments out another comment, with its stray -->', () => {
    const html =
      '<!-- old banner <!-- <style>.banner{color:red}</style> --> -->\n<p>Body text</p>';
    expect(stripHtml(html)).toBe('Body text');
  });

  it('an unterminated comment ends at the next ">", so the body survives', () => {
    expect(
      stripHtml(
        '<p>Hello</p><!-- tracking pixel <img src="x">\n<p>Still here</p>'
      )
    ).toBe('Hello\n\nStill here');
    // No ">" at all: only the "<!--" goes.
    expect(stripHtml('<p>Hello</p><!-- never closed')).toBe(
      'Hello\n\nnever closed'
    );
  });

  it('an unclosed hidden element drops only its opening tag', () => {
    expect(stripHtml('<p>Hi</p><style>.a{}<p>Body</p>')).toBe(
      'Hi\n\n.a{}\nBody'
    );
    expect(stripHtml('<head><title>T</title><p>Body without head end')).toBe(
      'Body without head end'
    );
  });

  // Live F3: a <style> block between a </td> and the next table took
  // the only separator with it, joining "Contact Support" and the text after.
  // Cells and blocks now end with a separator themselves, so a removed block
  // adds nothing (review).
  it('table cells and blocks keep their text apart, with or without a removed block', () => {
    expect(
      stripHtml(
        '<table><tr><td>Contact Support</td></tr></table><style>.x{display:none}</style><table><tr><td><span>xid880bf970</span></td></tr></table>'
      )
    ).toBe('Contact Support\n\nxid880bf970');
    expect(stripHtml('<td>Total</td><td>$12.50</td>')).toBe('Total $12.50');
    expect(stripHtml('<td>Total</td><!-- spacer --><td>$12.50</td>')).toBe(
      'Total $12.50'
    );
    expect(stripHtml('<TH>Item</TH ><th>Price</th>')).toBe('Item Price');
    expect(
      stripHtml(
        '<table><tr><td>A</td><td>1</td></tr><tr><td>B</td><td>2</td></tr></table><p>After</p>'
      )
    ).toBe('A 1\nB 2\n\nAfter');
  });

  it.each([
    ['tr', '<tr><td>One</td></tr><tr><td>Two</td></tr>', 'One\nTwo'],
    ['li', '<ul><li>One</li><li>Two</li></ul>Next', '- One\n- Two\n\nNext'],
    ['ol', '<ol><li>One</li></ol>Next', '1. One\n\nNext'],
    ['div', '<div>One</div><div>Two</div>', 'One\nTwo'],
    ['h1', '<h1>Title</h1>Body', 'Title\nBody'],
    ['h6', '<H6>Small</H6>Body', 'Small\nBody'],
    ['blockquote', '<blockquote>Quoted</blockquote>Reply', 'Quoted\nReply'],
    ['table', '<table><tr><td>Cell</td></tr></table>Text', 'Cell\n\nText'],
  ])('</%s> ends a line', (_tag, html, text) => {
    expect(stripHtml(html)).toBe(text);
  });

  it('a removed block between two runs of text adds nothing, as browsers show it', () => {
    expect(stripHtml('<span>Hel</span><!-- x --><span>lo</span>')).toBe(
      'Hello'
    );
    expect(stripHtml('Hel<!-- x -->lo <span>a</span>')).toBe('Hello a');
    expect(stripHtml('<b>Order</b><script>t()</script>42')).toBe('Order42');
    // Whitespace already there: no extra line.
    expect(stripHtml('<p>One</p>\n<style>.a{}</style>\n<p>Two</p>')).toBe(
      'One\n\nTwo'
    );
  });

  it('nested blocks keep at most one blank line (#370 tidy)', () => {
    expect(
      stripHtml(
        '<div><div><div><p>One</p></div></div></div><div><div><p>Two</p></div></div>'
      )
    ).toBe('One\n\nTwo');
  });

  it('a cell at the end of a line leaves no trailing space', () => {
    expect(
      stripHtml('<tr><td>A</td><td>1</td></tr>\n<tr><td>B</td></tr>')
    ).toBe('A 1\nB');
    // A row end the source already breaks: no blank line between rows.
    expect(
      stripHtml(
        '<table>\r\n<tr><td>A</td></tr>  \r\n<tr><td>B</td></tr>\n</table>'
      )
    ).toBe('A\nB');
  });

  it('closing tags followed by long space runs stay linear', () => {
    const make = (n) => `${`</tr>${' '.repeat(50)}`}x`.repeat(n);
    const t0 = performance.now();
    stripHtml(make(20000));
    const tSmall = Math.max(performance.now() - t0, 1);
    const t1 = performance.now();
    stripHtml(make(160000));
    expect((performance.now() - t1) / tSmall).toBeLessThan(24);
  });

  it('a comment closed with "--!>" ends there, as in browsers', () => {
    expect(
      stripHtml('<p>One</p><!-- note --!><p>Two</p><!-- x --><p>Three</p>')
    ).toBe('One\n\nTwo\n\nThree');
  });

  it('ignores the self-closing slash on <script/> and <style/> (#414 review)', () => {
    expect(
      stripHtml('<script src="a.js"/>var tracked = 1;</script><p>Body</p>')
    ).toBe('Body');
    expect(stripHtml('<style/>.a { color: red }</style><p>Body</p>')).toBe(
      'Body'
    );
    // No closing tag: only the opening tag goes, as before.
    expect(stripHtml('<script src="a.js" /><p>Body</p>')).toBe('Body');
  });

  it('a <head> with no </head> ends at <body>', () => {
    expect(
      stripHtml('<html><head><meta charset="utf-8"><body><p>Body</p></body>')
    ).toBe('Body');
  });

  it('leaves text after a lone "<" or "<!" in place', () => {
    expect(stripHtml('<p>a < b and c <! d</p>')).toBe('a < b and c ! d');
  });

  it.each([
    ['<img alt="a > b" src="x">T', 'T'],
    ['<img alt="a > b"src="x">end', 'b"src="x">end'],
    ['<img alt="a"src="a > b">end', 'end'],
    ['<img alt="a > b"/>end', 'end'],
    ['<a href="x>Click "here" now</a> more', 'Click "here" now more'],
    ["<a title='x < 2 > Click 'here' now</a>", "Click 'here' now"],
    ['<span title="a < b and c > d">A\nB</span>', 'A B'],
    ['<div title="display:none >">Keep</div>', 'Keep'],
    ['<a href=page?q=">Open</a> "now"', 'Open "now"'],
    ['<p>Limit: 1 < 2 and 3 > 2</p>', 'Limit: 1 < 2 and 3 > 2'],
    ['1 <2 > 0 </3 > 1 <', '1 <2 > 0 1 <'],
    ['A</ p>B</>C', 'ABC'],
    ['A</3<b>B</b> C</3', 'A</3B C</3'],
    ['<!a="> text <b class="x">bold</b>', 'text bold'],
    ['<?a="> text <b class="x">bold</b>', 'text bold'],
    ['<p =">">', '">'],
    ['<p=">">', '">'],
    ['<img alt="a <b> c">end', 'img alt="a c">end'],
    ["<a title='x>pay <b class='y'>here</b>", 'pay here'],
    ['<a title="a > b < c">D</a>', 'D'],
    ["<a title='x <3 > y < 5'>Keep</a>", 'Keep'],
    ['<a title="x > pay < 5 <B class="y">here</B>', 'pay < 5 here'],
    ["<p title=it's>One</p><a don't>Two</a>", 'One\n\nTwo'],
    ['<a title="never closed>Keep <b>this</b>', 'Keep this'],
    [`<p title = 'a > b'>One</p title="x > y">Two`, 'One\n\nTwo'],
    ['<ol reversed title=">"><li title=">">A<li>B</ol>', '2. A\n1. B'],
    // As in v3.14.7, a nested tag breaks the quote, even a hidden tag.
    ['<span title="<style>">Keep</span><style>x</style>', 'span title="'],
    ['<style title=">">css</style title=">">Visible', 'Visible'],
    ['<p>a < b, 1<2, <3, <-</p>', 'a < b, 1<2, <3, <-'],
    ['<p>Email <foo@example.org> or <https://example.org></p>', 'Email or'],
    ['Start <a href=x', 'Start a href=x'],
    ['<a title="open</body></html>', 'a title="open'],
    ['<style x<p>A</p>', 'A'],
    ['<style>css</style unfinished<p>Keep</p>', 'Keep'],
    ['<style><!-- p{} </style>Text', 'Text'],
    ['<script>if (a<b) x="</script>Text', 'Text'],
    ['<head title=">"><!-- <body>Body', 'Body'],
    ['<title title=">">only the tag goes', 'only the tag goes'],
    ['<!-- <style> -->Keep</style>', 'Keep'],
  ])('tag boundaries (#564): %s', (html, expected) => {
    expect(stripHtml(html)).toBe(expected);
  });

  /** Milliseconds one run of `fn` takes. */
  const timed = (fn) => {
    const started = performance.now();
    fn();
    return performance.now() - started;
  };

  /**
   * Linear, not quadratic: 8 times the input takes about 8 times as long
   * (64 times if quadratic). A ratio of the fastest of three runs, not a
   * wall-clock limit, so a slow CI machine can't fail it. The first run of
   * each size has a generous cap, so a quadratic regression fails in
   * seconds rather than hanging the suite.
   */
  const expectLinear = (make, n) => {
    const small = make(n);
    const big = make(n * 8);
    const fastest = (input, cap) => {
      let best = timed(() => stripHtml(input));
      expect(best).toBeLessThan(cap);
      for (let run = 0; run < 2; run++) {
        best = Math.min(
          best,
          timed(() => stripHtml(input))
        );
      }
      return best;
    };
    const tSmall = Math.max(fastest(small, 1000), 1);
    const tBig = fastest(big, 10000);
    expect(tBig / tSmall).toBeLessThan(24);
  };

  it('handles 1 MB of realistic marketing HTML in linear time', () => {
    const block = `<!--[if mso]><table><tr><td><![endif]--><style>@media (max-width:600px){.c{width:100%}}</style><!-- <style>${CSS_LINES}</style> --><table class="c"><tr><td><p>Deal of the day</p></td></tr></table><!--[if mso]></td></tr></table><![endif]-->`;
    const page = (count) =>
      `<html><head><title>x</title></head><body>${block.repeat(count)}</body></html>`;
    const count = Math.ceil(1_000_000 / block.length);
    const text = stripHtml(page(count));
    expect(text.startsWith('Deal of the day')).toBe(true);
    expect(text).not.toContain('{');
    expectLinear(page, Math.ceil(count / 8));
  });

  it('handles a million literal less-than signs in one quoted value (#564)', () => {
    const make = (n) => `<span title="a > ${'<'.repeat(n)} b">A</span>`;
    expect(stripHtml(make(1_000_000))).toBe('A');
    expectLinear(make, 125000);
  });

  it.each([
    ['quoted tag openers (#564)', (n) => '<a b="'.repeat(n)],
    ['literal less-than signs (#564)', (n) => '<'.repeat(n * 7)],
    ['alternating quotes (#564)', (n) => `<a b="><a b='>`.repeat(n)],
    ['broken closing tags (#564)', (n) => '</ '.repeat(n)],
    ['unclosed values (#564)', (n) => '<a b="x>'.repeat(n)],
    [
      'quotes in link text (#564)',
      (n) => '<a href="x>Click "here" now</a>'.repeat(n),
    ],
    [
      'unclosed values with comparisons (#564)',
      (n) => '<a b="x > y < 2 '.repeat(n),
    ],
    ['unterminated comments', (n) => '<!--'.repeat(n)],
    ['comments with no ">"', (n) => '<!-- -'.repeat(n)],
    ['comments with no end but "--!"', (n) => '<!-- --!'.repeat(n)],
    ['unclosed style tags', (n) => '<style>'.repeat(n)],
    ['unclosed self-closed script tags', (n) => '<script/>'.repeat(n)],
    ['unclosed head tags', (n) => '<head>'.repeat(n)],
    ['look-alike close tags', (n) => `<style>${'</styles'.repeat(n)}`],
    ['downlevel-revealed openers', (n) => '<![if !mso]>'.repeat(n)],
    [
      'comment ends with whitespace runs',
      (n) => `<!-- -->${' '.repeat(n * 3)}x`.repeat(2),
    ],
  ])('pathological input (%s) stays linear', (_label, make) => {
    expectLinear(make, 20000);
  });

  // Fourth live pass N1: text joined at opening block tags and at block
  // elements outside the old separator list. The crafted body from the live
  // test (F3-414-read-email.txt), with its CRLF table.
  const CRAFTED =
    '<html><head><title>ZZTITLE hidden</title><style>.zzcss{color:red}</style></head><body><table><tr><td>Item</td><td>Qty</td><th>Price</th></tr><tr><td>Banh mi</td><td>2</td><td>$12.50</td></tr><tr><td>Total</td><!-- hidden comment --><td>$25.00</td></tr></table><table>\r\n<tr>\r\n<td>CRLF1</td>\r\n<td>CRLF2</td>\r\n</tr>\r\n<tr><td>CRLF3</td><TD>UPPER</TD ><td >Spaced</td ></tr>\r\n</table><div>Cell</div><style>.x{a:b}</style><div>AfterStyle</div><ul><li>One</li><li>Two</li></ul><ol><li>Three</li></ol>Para after list<div><div><div>Deep</div></div></div>NextDeep<h1>Heading</h1>Body after heading<h2>Sub</h2>More<blockquote>Quoted</blockquote>AfterQuote<p>Para1</p><p>Para2</p>Line<br>Break<br/>Again<center>Centered</center>AfterCenter<section>Sect</section>AfterSect<footer>Foot</footer>AfterFoot<dl><dt>Term</dt><dd>Def</dd></dl>AfterDl<hr>AfterHr<span>Inline</span><span>Join</span> <a href="https://example.invalid">Link</a><td>LooseCell</td>LooseAfter<div>Pad​​͏­­ end</div><div>Emoji \u{1F469}‍\u{1F469}‍\u{1F467} ok</div><table><tr><td>A</td><td></td><td></td><td>B</td></tr></table><div>&nbsp;</div><div>&nbsp;</div><div>AfterNbsp</div><!--[if mso]><table><tr><td>MSOONLY</td></tr></table><![endif]--><div>Visible end</div></body></html>';

  it('separates every block and cell boundary in the crafted live-test body (N1)', () => {
    expect(stripHtml(CRAFTED)).toBe(
      [
        'Item Qty Price',
        'Banh mi 2 $12.50',
        'Total $25.00',
        '',
        'CRLF1 CRLF2',
        'CRLF3 UPPER Spaced',
        '',
        'Cell',
        'AfterStyle',
        '- One',
        '- Two',
        '',
        '1. Three',
        '',
        'Para after list',
        'Deep',
        'NextDeep',
        'Heading',
        'Body after heading',
        'Sub',
        'More',
        'Quoted',
        'AfterQuote',
        'Para1',
        '',
        'Para2',
        '',
        'Line',
        'Break',
        'Again',
        'Centered',
        'AfterCenter',
        'Sect',
        'AfterSect',
        'Foot',
        'AfterFoot',
        'Term',
        'Def',
        '',
        'AfterDl',
        'AfterHrInlineJoin Link LooseCell LooseAfter',
        'Pad end',
        'Emoji \u{1F469}‍\u{1F469}‍\u{1F467} ok',
        'A B',
        '',
        'AfterNbsp',
        'Visible end',
      ].join('\n')
    );
  });

  it.each([
    'address',
    'article',
    'aside',
    'blockquote',
    'center',
    'dd',
    'div',
    'dt',
    'fieldset',
    'figure',
    'footer',
    'form',
    'h1',
    'h6',
    'header',
    'main',
    'nav',
    'section',
    'tr',
  ])('<%s> breaks the line where it opens and where it closes (N1)', (tag) => {
    expect(stripHtml(`Before<${tag} class="x">Inside</${tag}>After`)).toBe(
      'Before\nInside\nAfter'
    );
  });

  it('<hr> and <br> break the line; opening <p>, <table>, <ul>, <ol> and <dl> do too (N1)', () => {
    expect(stripHtml('One<hr>Two<hr/>Three')).toBe('One\nTwo\nThree');
    expect(stripHtml('Line<br>Break')).toBe('Line\nBreak');
    expect(stripHtml('Intro<p>Para</p>')).toBe('Intro\nPara');
    expect(stripHtml('Intro<table><tr><td>Cell</td></tr></table>')).toBe(
      'Intro\nCell'
    );
    expect(stripHtml('Intro<ul><li>One</li></ul>')).toBe('Intro\n- One');
    expect(stripHtml('Intro<dl><dt>Term</dt></dl>')).toBe('Intro\nTerm');
  });

  it('inline elements join as a browser shows them (N1)', () => {
    expect(
      stripHtml(
        '<p>Say<span>Hi</span><a href="x">There</a><b>Bold</b><i>It</i><strong>S</strong><em>E</em><font>F</font></p>'
      )
    ).toBe('SayHiThereBoldItSEF');
  });

  it('a <br> between blocks leaves one blank line; a <br> ending a block adds none (N1)', () => {
    expect(stripHtml('<div>One</div><br><div>Two</div>')).toBe('One\n\nTwo');
    expect(stripHtml('<div>One<br></div><div>Two</div>')).toBe('One\nTwo');
    expect(stripHtml('One<br><br>Two')).toBe('One\n\nTwo');
    // A source line break after <br> is not a second break.
    expect(stripHtml('One<br>\r\nTwo')).toBe('One\nTwo');
  });

  it('an &nbsp; spacer block keeps the paragraphs apart, as it does on screen (N1)', () => {
    expect(stripHtml('<div>Para1</div><div>&nbsp;</div><div>Para2</div>')).toBe(
      'Para1\n\nPara2'
    );
  });

  it('collapses space runs, empty cells and &nbsp; indentation (N1)', () => {
    expect(stripHtml('<td>A</td><td></td><td> </td><td>B</td>')).toBe('A B');
    expect(
      stripHtml(
        '<div>&nbsp;&nbsp; Indented&nbsp;</div><div>  Next   line  </div>'
      )
    ).toBe('Indented\nNext line');
    expect(stripHtml('<p>a\t\t b</p>')).toBe('a b');
    // A source line break with no tag at it is a space, as on screen (P11).
    expect(stripHtml('<p>first line\r\n    second line</p>')).toBe(
      'first line second line'
    );
  });

  it('cells of one row stay on one line, however the source wraps them (N1)', () => {
    expect(
      stripHtml(
        '<tr>\n  <td>A</td>\n  <td>B</td>\n</tr>\n<tr>\n  <td>C</td>\n</tr>'
      )
    ).toBe('A B\nC');
  });

  it('keeps the whitespace inside <pre> (N1)', () => {
    expect(
      stripHtml('<p>Code:</p><pre>\nif (x) {\n    run();\n}</pre><p>After</p>')
    ).toBe('Code:\n\nif (x) {\n    run();\n}\n\nAfter');
  });

  it('a list nested in a list item adds no blank line (review)', () => {
    expect(
      stripHtml(
        '<ul><li>One<ul><li>Sub</li></ul></li><li>Two</li></ul><p>After</p>'
      )
    ).toBe('- One\n  - Sub\n- Two\n\nAfter');
    expect(
      stripHtml(
        '<ol><li>One<ol><li>Sub<ul><li>Deep</li></ul></li></ol></li><li>Two</li></ol>Next'
      )
    ).toBe('1. One\n  1. Sub\n    - Deep\n2. Two\n\nNext');
  });

  it('keeps the blank lines inside <pre> (review)', () => {
    expect(stripHtml('<p>Log:</p><pre>a\n\n\n\nb\n   \nc</pre>After')).toBe(
      'Log:\n\na\n\n\n\nb\n   \nc\n\nAfter'
    );
  });

  it('control characters in the source cannot pose as layout marks (N1)', () => {
    expect(
      stripHtml('a\u0001b\u0002c\u0003d\u0004e\u0005f\u0006g\u0007h')
    ).toBe('abcdefgh');
  });

  it.each([
    ['opening and closing blocks', (n) => '<div><p>x</p></div>'.repeat(n)],
    ['nbsp spacer blocks', (n) => '<div>&nbsp;</div>'.repeat(n)],
    ['one long block-and-space run', (n) => `a${'<div> \n'.repeat(n)}b`],
    ['unclosed pre tags', (n) => '<pre> x \n'.repeat(n)],
    ['tags with long attributes', (n) => `<div ${'a'.repeat(n)}`.repeat(4)],
    ['deeply nested list items (P11)', (n) => '<ol><li>x'.repeat(n)],
    ['hard-wrapped lines (P11)', (n) => 'word\n'.repeat(n)],
    ['lettered list items (Q2)', (n) => '<ol type="a"><li>x'.repeat(n)],
    [
      'roman items from a large start (Q2)',
      (n) => `<ol type="I" start="999999999">${'<li>x'.repeat(n)}</ol>`,
    ],
    ['reversed lists (Q2)', (n) => '<ol reversed><li>x</li>'.repeat(n)],
    ['item values (Q2)', (n) => '<ol><li value="7">x'.repeat(n)],
    [
      'list tags with many attributes (Q2)',
      (n) => `<ol ${'a="b" '.repeat(n)}>`,
    ],
    ['list tags with unclosed quotes (Q2)', (n) => `<ol ${'"\''.repeat(n)}>`],
    [
      'long list styles (Q2)',
      (n) => `<ol style="${'list-style-type:lower-roman;'.repeat(n)}"><li>x`,
    ],
    ['line breaks in list items (I2)', (n) => `<li>${'a<br>'.repeat(n)}`],
    [
      'a <pre> in a list item (I2)',
      (n) => `<li>x<pre>${' a\n'.repeat(n)}</pre>`,
    ],
    [
      'nested lists that close (I2)',
      (n) => '<ul><li>x<ul><li>y</ul>z'.repeat(n),
    ],
    ['closed pre blocks (Q1, I1)', (n) => '<pre>a\n</pre>\n<p>b</p>'.repeat(n)],
  ])('layout input (%s) stays linear (N1)', (_label, make) => {
    expectLinear(make, 20000);
  });
});

describe('stripHtml decodes every valid character reference (#414, fifth live pass P2)', () => {
  test.each([
    [
      'decimal astral emoji',
      '&#127945;<b> North Melbourne v Sydney</b>',
      '🏉 North Melbourne v Sydney',
    ],
    ['hex astral emoji', '&#x1F4C5; Date', '📅 Date'],
    ['decimal BMP', 'caf&#233;', 'café'],
    ['hex BMP, upper-case X', '&#X2014;', '—'],
    [
      'windows-1252 range (as browsers)',
      'it&#146;s &#150; &#128;5',
      'it’s – €5',
    ],
  ])('%s', (_n, html, text) => {
    expect(stripHtml(html)).toBe(text);
  });

  test.each([
    ['rsquo', '’'],
    ['lsquo', '‘'],
    ['rdquo', '”'],
    ['ldquo', '“'],
    ['mdash', '—'],
    ['ndash', '–'],
    ['hellip', '…'],
    ['copy', '©'],
    ['reg', '®'],
    ['trade', '™'],
    ['euro', '€'],
    ['pound', '£'],
    ['bull', '•'],
    ['middot', '·'],
    ['laquo', '«'],
    ['raquo', '»'],
    ['times', '×'],
    ['deg', '°'],
    ['eacute', 'é'],
    ['Eacute', 'É'],
  ])('named &%s;', (name, ch) => {
    expect(stripHtml(`a&${name};b`)).toBe(`a${ch}b`);
  });

  test.each([
    ['an unknown name', '&notanentity;'],
    ['a name in the wrong case', '&Copy;'],
    ['a name that needs its semicolon', '&mdash 5 &hellip &apos &Yuml &euro'],
    ['a bare ampersand', '& &; &# &#; &#x; &#xg; &-'],
    // Without a semicolon, a URL's parameters are not references. In text a
    // browser decodes `&copy=2` even so; here the address matters more.
    [
      'a URL with parameters',
      'https://example.com/?a=1&copy=2&reg=x&lt=3&amp=4',
    ],
    ['longer parameter names', '/?a=1&copyright=2&notify=3&section=4&ampere'],
    ['a name run into a number', '&copy2026 &yen5'],
  ])('%s stays as text', (_n, text) => {
    expect(stripHtml(`<p>a ${text} b</p>`)).toBe(`a ${text} b`);
  });

  // What a browser recovers from (#421)
  test.each([
    ['&copy 2026', '© 2026'],
    ['Tom &amp Ann, R&ampD', 'Tom & Ann, R&ampD'],
    ['5 &lt 6 &gt 4 &quot;x&quot', '5 < 6 > 4 "x"'],
    ['caf&eacute, 20&deg.', 'café, 20°.'],
    ['&AMP;&AMP &LT;&GT; &QUOT;x&QUOT; &COPY; &REG &TRADE;', '&& <> "x" © ® ™'],
    ['&#169 y, &#169y, &#xA9 y, &#8364', '© y, ©y, © y, €'],
    ['&#0000000000169; &#x00000000A9;', '© ©'],
    ['?a=1&amp;copy=2', '?a=1&copy=2'],
    // No character: U+FFFD
    [
      '&#0; &#xD800; &#xDFFF; &#1114112; &#x110000;',
      '\uFFFD \uFFFD \uFFFD \uFFFD \uFFFD',
    ],
    [`&#${'9'.repeat(400)}; &#x${'F'.repeat(400)};`, '\uFFFD \uFFFD'],
    // A control character: shown as nothing
    ['a&#129;b&#1;c&#127;d&#x9D;e&#11;f', 'abcdef'],
    ['a&#12;b', 'a b'],
  ])('%j reads as %j', (html, text) => {
    expect(stripHtml(`<p>${html}</p>`)).toBe(text);
  });

  test('nothing is decoded twice, and no reference makes a tag', () => {
    expect(
      stripHtml(
        '<p>&amp;lt;b&amp;gt; &amp lt; &#38;lt; &#38lt; &am&#1;p;lt;</p>'
      )
    ).toBe('&lt;b&gt; & lt; &lt; &lt; &amp;lt;');
    // The one `<br>` is the tag; the references stay characters
    expect(stripHtml('<p>a&lt br&gt b&#60br&#62c<br>d</p>')).toBe(
      'a< br> b<br>c\nd'
    );
  });

  test('a reference can’t fake the marks the layout is built from', () => {
    for (let code = 0; code < 0xa0; code++) {
      for (const end of [';', ' ']) {
        const text = stripHtml(`<p>a&#${code}${end}b</p>`);
        // eslint-disable-next-line no-control-regex
        expect(text).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
        expect(text).toMatch(/^a[^]*b$/);
        expect(text).not.toMatch(/\n(?:[-•]|\d+\.) /);
      }
    }
  });

  test('decoded after tag removal: an escaped reference stays text', () => {
    expect(stripHtml('<p>&amp;#60;b&amp;#62; &amp;rsquo;</p>')).toBe(
      '&#60;b&#62; &rsquo;'
    );
  });

  test('a decoded < never becomes markup', () => {
    expect(stripHtml('&#60;script&#62;x&#60;/script&#62;')).toBe(
      '<script>x</script>'
    );
  });

  test('many references stay linear', () => {
    const html = '&#127945;&rsquo;&#x1;&bogus;'.repeat(20000);
    const started = Date.now();
    stripHtml(html);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test.each(['&', '&#', '&#x', '&a', '&copy', '&#1', '&#1;', '9', 'f'])(
    'a long run of %j stays linear',
    (piece) => {
      for (const start of ['', '&#', '&#x', '&']) {
        const html = start + piece.repeat(200000);
        const started = Date.now();
        stripHtml(html);
        expect(Date.now() - started).toBeLessThan(1000);
      }
    }
  );
});

describe('stripHtml: source line breaks and list bullets (#414, fifth live pass P11)', () => {
  test('a paragraph hard-wrapped in the source reads as one line', () => {
    expect(
      stripHtml(
        '<p>This is a long\r\nhard-wrapped paragraph\n   of text.</p>\n<p>Next\nparagraph</p>'
      )
    ).toBe('This is a long hard-wrapped paragraph of text.\n\nNext paragraph');
  });

  // Wave K review: alerts and cron mail sent as text/html with no markup
  // lost every line break. A body with no tags reads as plain text.
  test('a body with no tags keeps its line breaks, as plain text', () => {
    expect(stripHtml('line one\nline two\n\nline three')).toBe(
      'line one\nline two\n\nline three'
    );
    expect(
      stripHtml('CRON: backup\r\nstatus: OK &amp; done\r\n\r\n\r\n\r\nexit 0')
    ).toBe('CRON: backup\nstatus: OK & done\n\nexit 0');
    // A comment or a <style> block removed first still leaves no tags.
    expect(stripHtml('<!-- x -->a\nb')).toBe('a\nb');
    // "<" that opens no tag is text.
    expect(stripHtml('if a < b\nthen c')).toBe('if a < b\nthen c');
  });

  test('one tag is enough for the browser rules', () => {
    expect(stripHtml('line one\nline two<br>line three')).toBe(
      'line one line two\nline three'
    );
  });

  test('<br> and block boundaries still break the line; no words join', () => {
    expect(stripHtml('One<br>\nTwo\n<div>Three\n</div>\nFour')).toBe(
      'One\nTwo\nThree\nFour'
    );
    expect(stripHtml('<span>Hel</span>\n<span>lo</span>')).toBe('Hel lo');
  });

  test('<pre> keeps its line breaks beside hard-wrapped text', () => {
    expect(
      stripHtml('<p>wrapped\ntext</p><pre>keep\nthese\n  lines</pre>after\nit')
    ).toBe('wrapped text\n\nkeep\nthese\n  lines\n\nafter it');
  });

  test('nested ul and ol: bullets, numbers and two spaces per level', () => {
    expect(
      stripHtml(
        [
          '<ul>',
          '  <li>Fruit',
          '    <ol>',
          '      <li>Apple</li>',
          '      <li>Pear',
          '        <ul><li>Nashi</li></ul>',
          '      </li>',
          '    </ol>',
          '  </li>',
          '  <li>Veg</li>',
          '</ul>',
          '<p>After</p>',
        ].join('\n')
      )
    ).toBe('- Fruit\n  1. Apple\n  2. Pear\n    - Nashi\n- Veg\n\nAfter');
  });

  test('an ordered list counts from its start, and unclosed items still count', () => {
    expect(stripHtml('<ol start="9"><li>Nine<li>Ten<li>Eleven</ol>')).toBe(
      '9. Nine\n10. Ten\n11. Eleven'
    );
  });

  test('an item whose content is a block gets its bullet on the same line', () => {
    expect(
      stripHtml(
        '<ul><li><p>Para item</p></li><li><div><b>Bold</b> item</div></li></ul>'
      )
    ).toBe('- Para item\n\n- Bold item');
  });

  test('an empty item adds no bullet; an item outside a list gets one', () => {
    expect(stripHtml('<ul><li></li><li> </li><li>Real</li></ul>')).toBe(
      '- Real'
    );
    expect(stripHtml('Intro<li>Loose</li>After')).toBe('Intro\n- Loose\nAfter');
  });

  test('a list inside a table cell', () => {
    expect(
      stripHtml(
        '<table><tr><td>Notes</td><td><ul><li>A</li><li>B</li></ul></td></tr></table>After'
      )
    ).toBe('Notes\n- A\n- B\n\nAfter');
  });

  test('Outlook MsoNormal paragraphs keep one blank line between them', () => {
    expect(
      stripHtml(
        '<p class=MsoNormal>Hi Sam,<o:p></o:p></p>\r\n<p class=MsoNormal><o:p>&nbsp;</o:p></p>\r\n<p class=MsoNormal>Thanks\r\nfor that.<o:p></o:p></p>'
      )
    ).toBe('Hi Sam,\n\nThanks for that.');
  });

  // Wave K review: an item with no text kept its bullet pending, so it
  // landed on the next paragraph ("- Footer"), indent and all.
  test('an item with no text (an icon) leaves no bullet for what follows', () => {
    expect(
      stripHtml('<ul><li>One</li><li><img src="x.png"></li></ul><p>Footer</p>')
    ).toBe('- One\n\nFooter');
    expect(
      stripHtml(
        '<table><tr><td><ul><li><a href="x"><img alt=""></a></li><li><img></li></ul></td></tr></table><p>© 2026 Shop</p>'
      )
    ).toBe('© 2026 Shop');
  });

  test('a nested list followed by a paragraph carries no indent or bullet', () => {
    expect(
      stripHtml(
        '<ul><li>Top<ul><li>Sub</li><li><img></li></ul></li></ul><p>After</p>'
      )
    ).toBe('- Top\n  - Sub\n\nAfter');
    // Unclosed items: the list's end clears the pending bullet too.
    expect(stripHtml('<ol><li>One<li><img></ol>Next')).toBe('1. One\n\nNext');
  });

  test('indentation stops at eight levels', () => {
    const text = stripHtml(`${'<ul><li>x'.repeat(12)}`);
    expect(text.split('\n').at(-1)).toBe(`${'  '.repeat(8)}- x`);
  });

  test('source control characters cannot pose as list marks', () => {
    expect(stripHtml('a\u0008b\u000Ec\u0010d\u0019e')).toBe('abcde');
    expect(stripHtml('a&#8;b&#14;c&#16;d')).toBe('abcd');
    expect(
      stripHtml('<ol><li>a\u001Ab\u001Bc\u001Cd\u001De\u001Ef\u001Fg</ol>')
    ).toBe('1. abcdefg');
  });
});

describe('stripHtml: <pre> edges (#414, sixth live pass Q1, I1)', () => {
  test('a line after a <pre> ending in a line break starts with no space', () => {
    expect(stripHtml('<pre>a\n</pre>\n<p>B</p>')).toBe('a\n\nB');
    expect(stripHtml('<p>x</p><pre>a\n</pre>\nB')).toBe('x\n\na\n\nB');
    expect(stripHtml('<pre>\na\n\n</pre>\n<div>B</div>')).toBe('a\n\nB');
    expect(stripHtml('<pre>a\n</pre>  \n\t <span>B</span> C')).toBe('a\n\nB C');
  });

  test('no collapsed space starts or ends a line', () => {
    const bodies = [
      '<pre>a\n</pre>\n<p>B</p>',
      '<pre>code\r\n</pre>\r\n<p>Minor · Functional Correctness</p>',
      '<p>x</p>\n<pre>a\n</pre>\n<p>B\n</p>\n<pre>c\n</pre> \n D',
      '<pre>a<td>\nb</pre> after',
      '<div>one\n</div>\n<pre>\ntwo\n</pre>\nthree <br>\n four',
    ];
    for (const body of bodies) {
      expect([body, stripHtml(body)]).not.toEqual([
        body,
        expect.stringMatching(/^ | $/m),
      ]);
    }
  });

  test('a <pre> followed by a block or text gets a blank line, as </p> does', () => {
    expect(stripHtml('Before<pre class="x">Inside</pre>After')).toBe(
      'Before\nInside\n\nAfter'
    );
    expect(stripHtml('<pre>a</pre>\n<p>B</p>')).toBe('a\n\nB');
    expect(stripHtml('<pre>a</pre><div>B</div>')).toBe('a\n\nB');
    expect(stripHtml('<pre>a</pre>B')).toBe('a\n\nB');
    expect(stripHtml('<p>a</p>B')).toBe('a\n\nB');
    // Opening one breaks the line, as <p> does.
    expect(stripHtml('A<pre>x</pre>')).toBe('A\nx');
  });
});

describe('stripHtml: list item continuation lines (#414, sixth live pass I2)', () => {
  test('a <br> in an item lines the next line up under its text', () => {
    expect(stripHtml('<ul><li>A <br> B</li></ul>')).toBe('- A\n  B');
    expect(stripHtml('<ol><li>A<br>B</li><li>C</li></ol>')).toBe(
      '1. A\n   B\n2. C'
    );
    expect(
      stripHtml('<ol start="10"><li>Ten<br>more</li></ol><p>After</p>')
    ).toBe('10. Ten\n    more\n\nAfter');
  });

  test('nested items hang under their own text', () => {
    expect(
      stripHtml('<ul><li>Top<ul><li>A<br>B</li></ul></li><li>Next</li></ul>')
    ).toBe('- Top\n  - A\n    B\n- Next');
  });

  test('blocks inside an item stay under its text too', () => {
    expect(stripHtml('<ul><li><p>P1</p><p>P2</p></li></ul>')).toBe(
      '- P1\n\n  P2'
    );
  });

  test('every line of a <pre> in an item hangs under its text, its own indent kept', () => {
    expect(
      stripHtml('<ol><li>Run:<pre>def f():\n    return 1</pre></li></ol>')
    ).toBe('1. Run:\n   def f():\n       return 1');
    // Blank lines inside it stay empty, with no trailing spaces.
    expect(stripHtml('<ul><li>Log<pre>a\n\n  b\n</pre>after</li></ul>')).toBe(
      '- Log\n  a\n\n    b\n\n  after'
    );
    expect(stripHtml('<ul><li>Top<pre>\n\nx</pre></li></ul>')).toBe(
      '- Top\n\n  x'
    );
  });

  test('text after a nested list lines up under its own item', () => {
    expect(stripHtml('<ul><li>Top<ul><li>A</li></ul>more</li></ul>')).toBe(
      '- Top\n  - A\n  more'
    );
    expect(
      stripHtml(
        '<ol><li>One<ul><li>A<ol type="a"><li>x</li></ol>back in A</li></ul>back in One</li><li>Two</li></ol>After'
      )
    ).toBe(
      '1. One\n  - A\n    a. x\n    back in A\n   back in One\n2. Two\n\nAfter'
    );
    // A stray closing tag pops nothing.
    expect(stripHtml('</ul><ul><li>A</li></ul></ul>B')).toBe('- A\n\nB');
  });

  test('the indent ends with the item', () => {
    expect(stripHtml('<ul><li>A<br>B</li></ul>After')).toBe(
      '- A\n  B\n\nAfter'
    );
    expect(stripHtml('<ul><li>A</li></ul><br>After')).toBe('- A\n\nAfter');
    expect(stripHtml('Intro<li>Loose</li>After<br>Line')).toBe(
      'Intro\n- Loose\nAfter\nLine'
    );
  });
});

describe('stripHtml: ordered list styles, start and value (#414, sixth live pass Q2)', () => {
  test.each([
    ['1', '1. x\n2. y\n3. z'],
    ['a', 'a. x\nb. y\nc. z'],
    ['A', 'A. x\nB. y\nC. z'],
    ['i', 'i. x\nii. y\niii. z'],
    ['I', 'I. x\nII. y\nIII. z'],
    ['q', '1. x\n2. y\n3. z'],
  ])('type="%s"', (type, expected) => {
    expect(stripHtml(`<ol type="${type}"><li>x<li>y<li>z</ol>`)).toBe(expected);
  });

  test.each([
    ['decimal', '1.'],
    ['lower-alpha', 'a.'],
    ['lower-latin', 'a.'],
    ['upper-alpha', 'A.'],
    ['upper-latin', 'A.'],
    ['lower-roman', 'i.'],
    ['upper-roman', 'I.'],
    ['disc', '-'],
    ['circle', '-'],
    ['square', '-'],
    ['georgian', '1.'],
  ])('list-style-type: %s', (style, label) => {
    expect(
      stripHtml(
        `<ol style="margin-top:0cm;list-style-type:${style}"><li>x</ol>`
      )
    ).toBe(`${label} x`);
  });

  test("list-style-type: none shows no marker, at the item's indent", () => {
    expect(
      stripHtml('<ol style="list-style-type: none"><li>x</li><li>y</li></ol>')
    ).toBe('x\ny');
    expect(
      stripHtml(
        '<ul><li>Top<ul style="list-style:none"><li>x<br>y</li></ul></li></ul>'
      )
    ).toBe('- Top\n  x\n  y');
  });

  test('a nav menu in a list-style: none <ul> shows its links with no bullets', () => {
    expect(
      stripHtml(
        '<table><tr><td><ul style="list-style: none; margin: 0; padding: 0"><li style="display:inline"><a href="https://x.invalid/a">Shop</a></li><li style="display:inline"><a href="https://x.invalid/b">Deals</a></li><li><a href="https://x.invalid/c">Help</a></li></ul></td></tr></table><p>Hello Sam,</p>'
      )
    ).toBe('Shop\nDeals\nHelp\n\nHello Sam,');
    expect(stripHtml('<ul type="none"><li>Home<li>About</ul>')).toBe(
      'Home\nAbout'
    );
  });

  test("Outlook's lettered sub-list keeps its letters", () => {
    expect(
      stripHtml(
        [
          '<ol style="margin-bottom:0cm" start="1" type="1">',
          '<li class=MsoListParagraph>Scope',
          '<ol style="margin-bottom:0cm" start="1" type="a">',
          '<li class=MsoListParagraph>first</li>',
          '<li class=MsoListParagraph>second</li>',
          '<li class=MsoListParagraph>third</li>',
          '</ol></li>',
          '<li class=MsoListParagraph>Cost</li>',
          '</ol>',
        ].join('\r\n')
      )
    ).toBe('1. Scope\n  a. first\n  b. second\n  c. third\n2. Cost');
  });

  test('CSS wins over type; the last declaration wins; case and spaces do not matter', () => {
    expect(
      stripHtml('<ol type="i" style="list-style-type:upper-alpha"><li>x</ol>')
    ).toBe('A. x');
    expect(
      stripHtml(
        '<OL STYLE=" LIST-STYLE-TYPE : Upper-Roman !important ; list-style-type: lower-alpha"><LI>x</OL>'
      )
    ).toBe('a. x');
    expect(
      stripHtml('<ol style="list-style: inside lower-roman"><li>x</ol>')
    ).toBe('i. x');
  });

  test('attributes are read with quotes, case and spacing as HTML reads them', () => {
    expect(stripHtml('<OL TYPE=a START=2><li>x</OL>')).toBe('b. x');
    expect(stripHtml("<ol type = 'A'   start = ' 3 '><li>x</ol>")).toBe('C. x');
    expect(stripHtml('<ol type="a"start="4"><li>x</ol>')).toBe('d. x');
    // Inside another attribute's value, `type=` and `start=` are not attributes.
    expect(
      stripHtml(
        '<ol title="type=a start=5" data-x=\'style="list-style-type:upper-roman"\'><li>x</ol>'
      )
    ).toBe('1. x');
    // The first of two attributes with the same name wins, as in HTML.
    expect(stripHtml('<ol type="I" type="a"><li>x</ol>')).toBe('I. x');
    // A start that is not a number is ignored.
    expect(stripHtml('<ol start="ten"><li>x</ol>')).toBe('1. x');
  });

  test('start, past 26 letters and outside the roman range', () => {
    expect(stripHtml('<ol type="a" start="3"><li>x</ol>')).toBe('c. x');
    expect(stripHtml('<ol type="a" start="26"><li>x<li>y<li>z</ol>')).toBe(
      'z. x\naa. y\nab. z'
    );
    expect(stripHtml('<ol type="A" start="702"><li>x<li>y</ol>')).toBe(
      'ZZ. x\nAAA. y'
    );
    expect(stripHtml('<ol type="i" start="1994"><li>x</ol>')).toBe(
      'mcmxciv. x'
    );
    expect(stripHtml('<ol type="I" start="3999"><li>x<li>y</ol>')).toBe(
      'MMMCMXCIX. x\n4000. y'
    );
    // Letters and numerals start at 1: zero and below are decimal.
    expect(stripHtml('<ol type="a" start="0"><li>x</ol>')).toBe('0. x');
    expect(stripHtml('<ol start="-2"><li>x<li>y<li>z</ol>')).toBe(
      '-2. x\n-1. y\n0. z'
    );
  });

  test('<li value> sets the number, and later items count on from it', () => {
    expect(stripHtml('<ol><li value="10">Ten<li>Eleven</ol>')).toBe(
      '10. Ten\n11. Eleven'
    );
    expect(
      stripHtml('<ol type="i"><li>one<li value="4">four<li>five</ol>')
    ).toBe('i. one\niv. four\nv. five');
    // Only in an ordered list.
    expect(stripHtml('<ul><li value="3">x</ul>')).toBe('- x');
  });

  test('reversed counts down from the number of items, or from start', () => {
    expect(stripHtml('<ol reversed><li>a<li>b<li>c</ol>')).toBe(
      '3. a\n2. b\n1. c'
    );
    expect(stripHtml('<ol reversed start="10" type="I"><li>a<li>b</ol>')).toBe(
      'X. a\nIX. b'
    );
    // Items of a nested list are not counted.
    expect(stripHtml('<ol reversed><li>a<ol><li>x<li>y</ol><li>b</ol>')).toBe(
      '2. a\n  1. x\n  2. y\n1. b'
    );
  });

  test('a lettered list nested in a bulleted one', () => {
    expect(
      stripHtml(
        '<ul><li>Steps<ol type="a"><li>x<li>y</ol></li><li>Next</li></ul>'
      )
    ).toBe('- Steps\n  a. x\n  b. y\n- Next');
  });
});
