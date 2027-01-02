/**
 * Stderr logger and redaction (#278).
 *
 * Default level logs no personal data; OUTLOOK_DEBUG adds detail with
 * addresses and opaque IDs masked; tokens, codes and secrets never appear.
 */
const { expectLinear } = require('../helpers/linear-time');

const {
  log,
  redact,
  isDebugEnabled,
  graphPathShape,
  withCallContext,
} = require('../../utils/logger');

const GRAPH_ID =
  'AAMkADQ5ZTY0YjU1LTk2ZWYtNDQ2Mi1iZTlhLTc0ZmM2ZDM4MzRkMgBGAAAAAACj3l1aVDpZQ5l9nrZ8w2hWBwBp2ZlAAA=';
const JWT =
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.eyJ1cG4iOiJqYW5lQGV4YW1wbGUuY29tIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';

describe('redact', () => {
  test('masks email addresses, including percent-encoded ones', () => {
    expect(redact('from jane.doe+news@example.co.uk today')).toBe(
      'from <redacted-email> today'
    );
    expect(redact('users/jane%40example.com/messages')).toBe(
      'users/<redacted-email>/messages'
    );
  });

  test('masks addresses with non-ASCII local parts and domains', () => {
    expect(redact('from josé@example.com today')).toBe(
      'from <redacted-email> today'
    );
    // e + combining acute accent
    expect(redact('jose\u0301@example.com')).toBe('<redacted-email>');
    expect(redact('to jane@exämple.de')).toBe('to <redacted-email>');
    expect(redact('用户@例子.广告')).toBe('<redacted-email>');
    expect(redact('users/josé%40example.com/messages')).toBe(
      'users/<redacted-email>/messages'
    );
  });

  test.each([
    ['a long run with no @', 200000, (n) => 'a'.repeat(n)],
    ['a long non-ASCII run with no @', 200000, (n) => 'é'.repeat(n)],
    ['a long run of dotted words', 70000, (n) => 'ab.'.repeat(n)],
    [
      'escaped apostrophes with no domain dot',
      50000,
      (n) => `${"a\\'".repeat(n)}@nodot`,
    ],
    ['many %40 with no domain dot', 50000, (n) => 'a%40'.repeat(n)],
    [
      'a long run of zeros before a semicolon',
      24000,
      (n) => `a${'0'.repeat(n)};`,
    ],
    [
      'HTML entities with no domain dot',
      35000,
      (n) => `${'a&#39;'.repeat(n)}@nodot`,
    ],
    ['many encoded @ signs without a dot', 35000, (n) => 'a&#64;'.repeat(n)],
    ['many adjacent addresses', 30000, (n) => "a@b.co'".repeat(n)],
    ['an @ before a long dotless domain', 200000, (n) => `a@${'b'.repeat(n)}`],
  ])('stays fast on %s', async (_label, size, make) => {
    await expectLinear(make, size, redact);
  });

  test('keeps the quotes around a quoted address', () => {
    expect(redact("address eq 'jane@example.com'")).toBe(
      "address eq '<redacted-email>'"
    );
  });

  test.each([
    '&#39;',
    '&#039;',
    '&#x27;',
    '&#X0027;',
    '&apos;',
    '&amp;',
    '&amp;#39;',
    '&plus;',
    '&period;',
  ])('masks the whole address across %s (#546)', (entity) => {
    expect(redact(`mary.o${entity}brien${entity}jr%40example.org`)).toBe(
      '<redacted-email>'
    );
  });

  test.each(['&#64;', '&#064;', '&#x40;', '&#X40;', '&#x0040;', '&commat;'])(
    'masks @ written as %s',
    (at) => {
      expect(redact(`o&amp;#39;neil${at}example.org`)).toBe('<redacted-email>');
    }
  );

  test.each([
    ['&#', '64;'],
    ['&#X', '40;'],
  ])('masks @ after many zeros in %s (#546)', async (prefix, end) => {
    const masked = await expectLinear(
      (n) => `ann${prefix}${'0'.repeat(n)}${end}example.org`,
      100_000,
      redact
    );
    expect(masked).toBe('<redacted-email>');
  });

  test.each([
    'to=ann@example.org&amp;cc=bob@example.net',
    '&#60;ann@example.org&#62;&#60;bob@example.net&#62;',
    ...['&#10;', '&#44;', '&#59;', '&#39;', '&', "'"].map(
      (sep) => `ann@example.org${sep}bob@example.net`
    ),
  ])('masks both addresses in %s (#546)', (line) => {
    expect(redact(line)).not.toMatch(/ann|bob|example/);
  });

  test('keeps the words and entities either side of an address', () => {
    expect(redact('Tom &amp; mary@example.org&#39;s note')).toBe(
      'Tom &amp; <redacted-email>&#39;s note'
    );
  });

  test('no name or domain survives random address separators (#546)', () => {
    // The pattern before 882ab847 (55b7462a), independent of git at test time.
    const previous =
      /(?<![\p{L}\p{N}\p{M}.!#$%&'’*+=?^_{|}~-])(?:[\p{L}\p{N}\p{M}.!#$%&’*+=?^_{|}~-]|\\'|(?<!\\)')+(?:@|%40)[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)+/gu;
    let seed = 546;
    const pick = (items) => {
      seed = (seed * 48271) % 2147483647;
      return items[Math.floor((seed / 2147483647) * items.length)];
    };
    const separators = [
      '&#10;',
      '&#44;',
      '&#59;',
      '&#39;',
      '&#62;&#60;',
      '&amp;cc=',
      '&amp;',
      '&',
      "'",
      ';',
      ',',
      '<',
      '>',
      '"',
      '=',
      ' ',
      "\\'",
      '\n',
    ];
    const leaks = [];
    const regressions = [];
    for (let i = 0; i < 4000; i++) {
      const count = pick([1, 2, 3, 4]);
      let input = '';
      const parts = [];
      for (let j = 0; j < count; j++) {
        const id = seed.toString(36);
        const join = pick(['', "'", '&#39;', '&amp;']);
        const first = `first${id}`;
        const last = `last${id}`;
        const host = `host${id}`;
        const domain = `domain${id}`;
        parts.push(first, last, host, domain);
        if (j) input += pick(separators);
        input += `${first}${join}${last}@${host}.${domain}`;
      }
      const old = input.replace(previous, '');
      const output = redact(input);
      for (const part of parts) {
        if (!output.includes(part)) continue;
        if (!old.includes(part)) regressions.push({ input, output, part });
        leaks.push({ input, output, part });
      }
    }
    expect(regressions.slice(0, 3)).toEqual([]);
    expect(leaks.slice(0, 3)).toEqual([]);
  });

  test('entities outside an address leave the sentence intact (#546)', () => {
    for (const before of [
      'Tom &amp; ',
      'it&#39;s from ',
      'Tom;',
      'Tom&#32;&amp;&#x20;',
    ]) {
      for (const quote of ['&#39;', '&quot;', '']) {
        const line = redact(`${before}${quote}mary@example.org${quote} today`);
        const masked = `<redacted-email>${quote} today`;
        expect([before + masked, before + quote + masked]).toContain(line);
      }
    }
  });

  test('an encoded name leaves the other masks and keepId intact (#546)', () => {
    const keep = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    const line = `mary.o&#39;brien@example.org ${keep} ${GRAPH_ID} ${JWT} password=test Bearer abc`;
    expect(redact(line, { keepId: (id) => id === keep })).toBe(
      `<redacted-email> ${keep} <id> <redacted-token> password=<redacted> Bearer <redacted-token>`
    );
  });

  test.each([
    ["from='o'brien@example.org'", "from='<redacted-email>'"],
    ["'name@example.org", "'<redacted-email>"],
    ["'a@b.com, c@d.com'", "'<redacted-email>, <redacted-email>'"],
    ["$filter='a@b.com'", "$filter='<redacted-email>'"],
    ["x&to='a@b.com'", "x&to='<redacted-email>'"],
    ["from='mary'@example.org invoice'", "from='<redacted-email> invoice'"],
  ])('keeps the opening quote in %s (#546)', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test.each([
    "mary.o'brien@example.org",
    "mary.o\\'brien@example.org",
    "mary\\'@example.org",
    "mary'@example.org",
    "o'neil'd'arcy'@example.org",
    "o''neil%40example.org",
    'josé.o’brien@example.org',
    'mary’@example.org',
  ])(
    'masks the whole name in %s, keeping any surrounding quotes (#546)',
    (address) => {
      for (const quote of ['', "'", '"']) {
        expect(redact(`from ${quote}${address}${quote}`)).toBe(
          `from ${quote}<redacted-email>${quote}`
        );
      }
    }
  );

  test('apostrophes do not restart a long failed match (#546)', async () => {
    await expectLinear((n) => `${"a'".repeat(n)}@nodot`, 32000, redact);
  });

  test('masks Message-IDs (they contain an @)', () => {
    const out = redact('Message-ID: <CAF=abc123XYZ@mail.gmail.com>');
    expect(out).not.toMatch(/mail\.gmail\.com|abc123XYZ/);
    expect(out).toContain('<redacted-email>');
  });

  test('masks long opaque IDs but keeps ordinary words and paths', () => {
    expect(redact(`me/messages/${GRAPH_ID}/attachments`)).toBe(
      'me/messages/<id>/attachments'
    );
    expect(redact('trace 3f2504e0-4f89-11d3-9a0c-0305e82c3301')).toBe(
      'trace <id>'
    );
    expect(redact('Combined search failed: status 400')).toBe(
      'Combined search failed: status 400'
    );
    expect(redact('content-filter-guard-something-really-long')).toBe(
      'content-filter-guard-something-really-long'
    );
  });

  test('masks JWTs and bearer tokens', () => {
    expect(redact(`token ${JWT} end`)).toBe('token <redacted-token> end');
    expect(redact('Authorization: Bearer abc.def-123')).toBe(
      'Authorization: Bearer <redacted-token>'
    );
  });

  test('masks secret-bearing keys in JSON, inspect output and query strings', () => {
    const json = JSON.stringify({
      access_token: 'at-value',
      refresh_token: 'M.C5_rt-value',
      client_secret: 'shh~value',
      device_code: 'dc-value',
      user_code: 'ABCD-EFGH',
      error: 'invalid_grant',
    });
    const out = redact(json);
    for (const secret of [
      'at-value',
      'M.C5_rt-value',
      'shh~value',
      'dc-value',
      'ABCD-EFGH',
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('invalid_grant');

    expect(redact("{ userCode: 'WXYZ1234', expiresIn: 900 }")).not.toContain(
      'WXYZ1234'
    );
    expect(
      redact('grant_type=authorization_code&code=0.AXoA-secret&state=s1')
    ).not.toContain('0.AXoA-secret');
    expect(
      redact('client_id=x&client_secret=hunter2&refresh_token=rt2')
    ).not.toMatch(/hunter2|rt2/);
  });

  test('keeps Graph error codes readable', () => {
    expect(
      redact('{"error":{"code":"ErrorItemNotFound","message":"Not found"}}')
    ).toContain('ErrorItemNotFound');
  });

  test('handles non-strings', () => {
    expect(redact(undefined)).toBe('');
    expect(redact(42)).toBe('42');
  });
});

describe('isDebugEnabled', () => {
  test.each(['true', '1', 'yes', 'on', 'TRUE', ' On '])('%p is on', (v) => {
    expect(isDebugEnabled(v)).toBe(true);
  });
  test.each([null, '', 'false', '0', 'no', 'off', 'verbose'])(
    '%p is off',
    (v) => {
      expect(isDebugEnabled(v)).toBe(false);
    }
  );

  test('reads OUTLOOK_DEBUG when called without an argument', () => {
    const saved = process.env.OUTLOOK_DEBUG;
    try {
      delete process.env.OUTLOOK_DEBUG;
      expect(isDebugEnabled()).toBe(false);
      process.env.OUTLOOK_DEBUG = 'yes';
      expect(isDebugEnabled()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.OUTLOOK_DEBUG;
      else process.env.OUTLOOK_DEBUG = saved;
    }
  });
});

describe('graphPathShape', () => {
  test('keeps Graph resource names and masks IDs, mailboxes and queries', () => {
    expect(graphPathShape(`me/messages/${GRAPH_ID}/attachments`)).toBe(
      'me/messages/{id}/attachments'
    );
    expect(
      graphPathShape(
        'https://graph.microsoft.com/v1.0/users/jane%40example.com/mailFolders/inbox/messages?$search="secret plans"'
      )
    ).toBe('users/<mailbox>/mailFolders/inbox/messages');
  });

  test('never keeps an unknown segment (folder names, free text)', () => {
    expect(graphPathShape('me/mailFolders/Project Phoenix/messages')).toBe(
      'me/mailFolders/{id}/messages'
    );
  });
});

describe('log', () => {
  let errorSpy;
  const saved = process.env.OUTLOOK_DEBUG;

  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
    if (saved === undefined) delete process.env.OUTLOOK_DEBUG;
    else process.env.OUTLOOK_DEBUG = saved;
  });

  const lines = () => errorSpy.mock.calls.map((c) => c.join(' '));

  test('info always writes one redacted line to stderr', () => {
    delete process.env.OUTLOOK_DEBUG;
    log.info('mailbox', 'jane@example.com');
    expect(lines()).toEqual(['mailbox <redacted-email>']);
  });

  test('debug is silent by default', () => {
    delete process.env.OUTLOOK_DEBUG;
    log.debug('Searching for "quarterly report"');
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('debug writes redacted detail when OUTLOOK_DEBUG is on', () => {
    process.env.OUTLOOK_DEBUG = 'yes';
    log.debug('search from', 'jane@example.com', {
      access_token: 'at-secret',
    });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^\[debug\] search from <redacted-email>/);
    expect(lines()[0]).not.toContain('at-secret');
  });

  test('debug keeps inspect quotes around lists and masks escaped names (#546)', () => {
    process.env.OUTLOOK_DEBUG = 'true';
    log.debug({ to: 'a@b.com, c@d.com' });
    log.debug({ query: 'a@b.com invoice' });
    log.debug({ subject: 're `x` "y" from mary.o\'brien@example.org' });
    expect(lines()).toEqual([
      "[debug] { to: '<redacted-email>, <redacted-email>' }",
      "[debug] { query: '<redacted-email> invoice' }",
      '[debug] { subject: \'re `x` "y" from <redacted-email>\' }',
    ]);
  });

  test('debug formats errors with redacted message and stack', () => {
    process.env.OUTLOOK_DEBUG = 'true';
    log.debug('failed:', new Error('no mailbox for jane@example.com'));
    expect(lines()[0]).toContain('no mailbox for <redacted-email>');
    expect(lines()[0]).not.toContain('jane@example.com');
  });

  test('note outside a call writes its own info line', () => {
    log.note('auth', 'refresh-failed');
    expect(lines()).toEqual(['auth=refresh-failed']);
  });

  test('note inside a call is collected for the call line instead', async () => {
    const notes = await withCallContext(async (ctx) => {
      log.note('graph', '403 GET me/messages');
      await Promise.resolve();
      log.note('auth', 'refresh-failed');
      return ctx.notes;
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(Object.fromEntries(notes)).toEqual({
      graph: '403 GET me/messages',
      auth: 'refresh-failed',
    });
  });

  test('increment counts inside a call', () => {
    const notes = withCallContext((ctx) => {
      log.increment('graphRetries');
      log.increment('graphRetries');
      return ctx.notes;
    });
    expect(notes.get('graphRetries')).toBe(2);
  });
});
