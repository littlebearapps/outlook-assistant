const {
  buildMailboxPrefix,
  validateMailboxPrefix,
} = require('../../utils/mailbox');
const config = require('../../config');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

describe('mailbox', () => {
  describe('buildMailboxPrefix', () => {
    describe('absent mailbox falls back to the signed-in user', () => {
      test('returns "me" for null and undefined', () => {
        expect(buildMailboxPrefix(null)).toBe('me');
        expect(buildMailboxPrefix(undefined)).toBe('me');
        expect(buildMailboxPrefix()).toBe('me');
      });

      test('returns "me" for empty and whitespace-only strings', () => {
        expect(buildMailboxPrefix('')).toBe('me');
        expect(buildMailboxPrefix('   ')).toBe('me');
        expect(buildMailboxPrefix('\t\n')).toBe('me');
      });

      test('returns "me" when the caller passes "me" explicitly', () => {
        expect(buildMailboxPrefix('me')).toBe('me');
        expect(buildMailboxPrefix('  me  ')).toBe('me');
      });
    });

    describe('valid addresses', () => {
      test('builds users/{address} for a normal address', () => {
        expect(buildMailboxPrefix('shared@company.com')).toBe(
          'users/shared@company.com'
        );
      });

      test('accepts subdomains and multi-label domains', () => {
        expect(buildMailboxPrefix('team@mail.corp.example.co.uk')).toBe(
          'users/team@mail.corp.example.co.uk'
        );
      });

      test('accepts dots, dashes and underscores in the local part', () => {
        expect(buildMailboxPrefix('first.last_x-y@company.com')).toBe(
          'users/first.last_x-y@company.com'
        );
      });

      test('trims leading/trailing whitespace', () => {
        expect(buildMailboxPrefix('  shared@company.com  ')).toBe(
          'users/shared@company.com'
        );
        expect(buildMailboxPrefix('\tshared@company.com\n')).toBe(
          'users/shared@company.com'
        );
      });
    });

    describe('path-segment shape', () => {
      test('returns the address raw — encoding happens once, in the Graph client', () => {
        // Pre-encoding here would double-encode (`+` → `%2B` → `%252B`) once
        // callGraphAPI encodes each path segment.
        expect(buildMailboxPrefix('sales+alerts@company.com')).toBe(
          'users/sales+alerts@company.com'
        );
        expect(buildMailboxPrefix('a@b.com')).not.toContain('%');
      });

      test('output is always a two-segment users/ prefix', () => {
        const prefix = buildMailboxPrefix('sales+alerts@company.com');
        expect(prefix.startsWith('users/')).toBe(true);
        // Nothing after `users/` may introduce another path segment.
        expect(prefix.slice('users/'.length)).not.toContain('/');
      });
    });

    describe('rejects values that could escape the path segment', () => {
      test.each([
        ['forward slash', 'a@b.com/messages'],
        ['leading slash', '/etc/passwd'],
        ['query character', 'a@b.com?$select=id'],
        ['fragment character', 'a@b.com#frag'],
        ['percent escape', 'a%2Fb@company.com'],
        ['internal space', 'shared mailbox@company.com'],
        ['space before domain', 'a@ b.com'],
      ])('rejects %s', (_label, value) => {
        expect(() => buildMailboxPrefix(value)).toThrow(/Invalid mailbox/);
      });

      test('rejects a pre-built users/ prefix (passthrough removed)', () => {
        expect(() => buildMailboxPrefix('users/shared@company.com')).toThrow(
          /Invalid mailbox/
        );
        expect(() => buildMailboxPrefix('users/foo')).toThrow(
          /Invalid mailbox/
        );
      });

      test('rejects non-address junk', () => {
        expect(() => buildMailboxPrefix('notanemail')).toThrow(
          /Invalid mailbox/
        );
        expect(() => buildMailboxPrefix('missing-domain@')).toThrow(
          /Invalid mailbox/
        );
        expect(() => buildMailboxPrefix('@missing-local.com')).toThrow(
          /Invalid mailbox/
        );
        expect(() => buildMailboxPrefix('no@dot')).toThrow(/Invalid mailbox/);
        expect(() => buildMailboxPrefix('two@at@signs.com')).toThrow(
          /Invalid mailbox/
        );
      });

      test('rejects a bare user GUID (schemas advertise addresses only)', () => {
        expect(() =>
          buildMailboxPrefix('48d31887-5fad-4d73-a9f5-3c356e68a038')
        ).toThrow(/Invalid mailbox/);
      });

      test('error message names the offending value', () => {
        expect(() => buildMailboxPrefix('users/foo')).toThrow(/users\/foo/);
      });
    });
  });

  describe('printable-ASCII only (F11)', () => {
    test.each([
      ['NUL byte', 'a@b.com\u0000'],
      ['zero-width space', 'a@b.com\u200b'],
      ['full-width slash and dots', 'a@b.com\uff0f..\uff0fgroups'],
      ['full-width dots as local part', '\uff0e\uff0e@b.com'],
      ['backslash', 'a\\..\\@b.com'],
      ['CRLF', 'a@b.com\r\nX-Injected: 1'],
      ['non-ASCII letters', 'ü@bücher.de'],
      ['hash', 'a#b@c.com'],
      ['empty domain label', 'a@b..com'],
      ['trailing dot', 'a@b.com.'],
      ['no TLD', 'a@localhost'],
    ])('rejects %s', (_label, value) => {
      expect(() => validateMailboxPrefix(value)).toThrow(/Invalid mailbox/);
    });

    test.each([
      "o'brien@contoso.com",
      'team+archive@contoso.com',
      'a_b-c.d@sub.contoso.co.uk',
    ])('accepts %s', (value) => {
      expect(validateMailboxPrefix(value)).toBe(`users/${value}`);
    });
  });

  describe('opt-in gate (OUTLOOK_SHARED_MAILBOX)', () => {
    let saved;
    beforeEach(() => {
      saved = config.SHARED_MAILBOX_MODE;
      config.SHARED_MAILBOX_MODE = 'off';
    });
    afterEach(() => {
      config.SHARED_MAILBOX_MODE = saved;
    });

    test('a shared mailbox is refused with setup guidance when support is off', () => {
      expect(() => buildMailboxPrefix('team@contoso.com')).toThrow(
        /OUTLOOK_SHARED_MAILBOX=read.*force=true/s
      );
    });

    test('the signed-in mailbox is unaffected when support is off', () => {
      expect(buildMailboxPrefix(null)).toBe('me');
      expect(buildMailboxPrefix('me')).toBe('me');
    });

    test('validateMailboxPrefix validates without the gate', () => {
      expect(validateMailboxPrefix('team@contoso.com')).toBe(
        'users/team@contoso.com'
      );
      expect(() => validateMailboxPrefix('a@b.c/../x')).toThrow(
        /Invalid mailbox/
      );
    });

    test('read mode enables the prefix', () => {
      config.SHARED_MAILBOX_MODE = 'read';
      expect(buildMailboxPrefix('team@contoso.com')).toBe(
        'users/team@contoso.com'
      );
    });
  });
});

describe('namedMailbox', () => {
  const { namedMailbox } = require('../../utils/mailbox');
  const TEAM = 'team@contoso.com';

  test.each([
    [undefined, undefined, null],
    [null, '', null],
    [' ', '\t', null],
    [TEAM, undefined, TEAM],
    [undefined, ` ${TEAM} `, TEAM],
    [' ', TEAM, TEAM],
    [TEAM, ' ', TEAM],
    [TEAM, 'Team@Contoso.com', TEAM],
    ['me', null, 'me'],
  ])('sharedMailbox %j, email %j: %j', (sharedMailbox, email, expected) => {
    expect(namedMailbox({ sharedMailbox, email })).toBe(expected);
  });

  test.each([
    [TEAM, 'other@contoso.com'],
    ['me', TEAM],
    [TEAM, 'me'],
  ])('%j and %j are two mailboxes', (sharedMailbox, email) => {
    expect(() => namedMailbox({ sharedMailbox, email })).toThrow(
      expect.objectContaining({
        ownMessage: true,
        nextStep: expect.any(String),
      })
    );
  });
});

describe('changing a shared mailbox', () => {
  const { buildWriteMailboxPrefix } = require('../../utils/mailbox');
  const SHARED = 'team@contoso.com';
  let saved;
  beforeEach(() => {
    saved = config.SHARED_MAILBOX_MODE;
  });
  afterEach(() => {
    config.SHARED_MAILBOX_MODE = saved;
  });

  test.each(['readwrite', 'send'])('%s allows it', (mode) => {
    config.SHARED_MAILBOX_MODE = mode;
    expect(buildWriteMailboxPrefix(SHARED)).toBe(`users/${SHARED}`);
  });

  test.each([
    ['read', /Changing a shared mailbox is turned off/],
    ['off', /Shared-mailbox support is turned off/],
    // Only a mode known to allow changes does.
    ['something-new', /Changing a shared mailbox is turned off/],
  ])('%s refuses it, in our own words with a next step', (mode, text) => {
    config.SHARED_MAILBOX_MODE = mode;
    expect(() => buildWriteMailboxPrefix(SHARED)).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(text),
        ownMessage: true,
        nextStep: expect.any(String),
      })
    );
  });

  test.each(['off', 'read', 'readwrite', 'send'])(
    '%s leaves the signed-in mailbox alone',
    (mode) => {
      config.SHARED_MAILBOX_MODE = mode;
      for (const own of [null, undefined, '', ' ', 'me']) {
        expect(buildWriteMailboxPrefix(own)).toBe('me');
      }
    }
  );

  test('an invalid address is named first', () => {
    config.SHARED_MAILBOX_MODE = 'read';
    expect(() => buildWriteMailboxPrefix('a@b.c/../x')).toThrow(
      /Invalid mailbox/
    );
  });
});

describe('sending as a shared mailbox (OUTLOOK_SHARED_MAILBOX=send)', () => {
  const {
    buildSendMailboxPrefix,
    resolveSendMailbox,
    sharedFrom,
  } = require('../../utils/mailbox');
  let saved;
  beforeEach(() => {
    saved = config.SHARED_MAILBOX_MODE;
  });
  afterEach(() => {
    config.SHARED_MAILBOX_MODE = saved;
  });

  test('only send allows a shared sender', () => {
    config.SHARED_MAILBOX_MODE = 'send';
    expect(buildSendMailboxPrefix('team@contoso.com')).toBe(
      'users/team@contoso.com'
    );
    for (const mode of ['read', 'readwrite']) {
      config.SHARED_MAILBOX_MODE = mode;
      expect(() => buildSendMailboxPrefix('team@contoso.com')).toThrow(
        /Sending and drafting as a shared mailbox is turned off.*OUTLOOK_SHARED_MAILBOX=send/s
      );
    }
  });

  test('with support off, the same guidance as every other tool', () => {
    config.SHARED_MAILBOX_MODE = 'off';
    expect(() => buildSendMailboxPrefix('team@contoso.com')).toThrow(
      /Shared-mailbox support is turned off/
    );
  });

  test('the refusal is our own text with a next step', () => {
    config.SHARED_MAILBOX_MODE = 'read';
    let error;
    try {
      buildSendMailboxPrefix('team@contoso.com');
    } catch (e) {
      error = e;
    }
    expect(error.ownMessage).toBe(true);
    expect(error.nextStep).toMatch(/Ask the user to enable it/);
  });

  test('the signed-in mailbox needs no opt-in', () => {
    config.SHARED_MAILBOX_MODE = 'off';
    expect(buildSendMailboxPrefix(null)).toBe('me');
    expect(resolveSendMailbox({})).toEqual({
      prefix: 'me',
      sharedMailbox: null,
    });
  });

  test('resolveSendMailbox takes sharedMailbox only, never an email alias', () => {
    config.SHARED_MAILBOX_MODE = 'send';
    expect(resolveSendMailbox({ sharedMailbox: ' team@contoso.com ' })).toEqual(
      {
        prefix: 'users/team@contoso.com',
        sharedMailbox: 'team@contoso.com',
      }
    );
    // On a compose tool `email` reads like a recipient (#422).
    expect(resolveSendMailbox({ email: 'team@contoso.com' })).toEqual({
      prefix: 'me',
      sharedMailbox: null,
    });
    expect(() => resolveSendMailbox({ sharedMailbox: 'a@b.c/../x' })).toThrow(
      /Invalid mailbox/
    );
  });

  test.each(['', '  ', 'me'])(
    'a sharedMailbox of %p that means the signed-in account is refused',
    (value) => {
      for (const mode of ['off', 'send']) {
        config.SHARED_MAILBOX_MODE = mode;
        let error;
        try {
          resolveSendMailbox({ sharedMailbox: value, email: 'team@x.com' });
        } catch (e) {
          error = e;
        }
        expect(error.ownMessage).toBe(true);
        expect(error.message).toMatch(/does not name a shared mailbox/);
        expect(error.nextStep).toMatch(/leave `sharedMailbox` out/);
      }
    }
  );

  describe('OUTLOOK_SEND_AS_MAILBOXES', () => {
    const { getSendAsMailboxes } = require('../../utils/mailbox');
    const savedList = process.env.OUTLOOK_SEND_AS_MAILBOXES;
    beforeEach(() => {
      config.SHARED_MAILBOX_MODE = 'send';
    });
    afterEach(() => {
      if (savedList === undefined) delete process.env.OUTLOOK_SEND_AS_MAILBOXES;
      else process.env.OUTLOOK_SEND_AS_MAILBOXES = savedList;
    });

    test('unset or blank means no extra restriction', () => {
      for (const value of [undefined, '', '   ']) {
        if (value === undefined) delete process.env.OUTLOOK_SEND_AS_MAILBOXES;
        else process.env.OUTLOOK_SEND_AS_MAILBOXES = value;
        expect(getSendAsMailboxes()).toBeNull();
        expect(buildSendMailboxPrefix('any@contoso.com')).toBe(
          'users/any@contoso.com'
        );
      }
    });

    test('a set value with no address refuses every shared mailbox', () => {
      process.env.OUTLOOK_SEND_AS_MAILBOXES = ' , ,';
      expect(getSendAsMailboxes()).toEqual([]);
      expect(() => buildSendMailboxPrefix('any@contoso.com')).toThrow(
        /not on the OUTLOOK_SEND_AS_MAILBOXES list/
      );
      expect(buildSendMailboxPrefix(null)).toBe('me');
    });

    test.each(['nonsense', '@contoso.com', 'contoso.com', 'any@contoso.com;'])(
      'a list with no valid address (%j) refuses every shared mailbox',
      (value) => {
        process.env.OUTLOOK_SEND_AS_MAILBOXES = value;
        expect(() => buildSendMailboxPrefix('any@contoso.com')).toThrow(
          /not on the OUTLOOK_SEND_AS_MAILBOXES list/
        );
      }
    );

    test('a listed mailbox passes, in any case', () => {
      process.env.OUTLOOK_SEND_AS_MAILBOXES = ' Team@Contoso.com ,b@x.test';
      expect(getSendAsMailboxes()).toEqual(['team@contoso.com', 'b@x.test']);
      expect(buildSendMailboxPrefix('team@contoso.com')).toBe(
        'users/team@contoso.com'
      );
      expect(buildSendMailboxPrefix('TEAM@CONTOSO.COM')).toBe(
        'users/TEAM@CONTOSO.COM'
      );
    });

    test('an unlisted mailbox is refused as final, without the list', () => {
      process.env.OUTLOOK_SEND_AS_MAILBOXES = 'team@contoso.com';
      let error;
      try {
        buildSendMailboxPrefix('ceo@contoso.com');
      } catch (e) {
        error = e;
      }
      expect(error.ownMessage).toBe(true);
      expect(error.message).toMatch(
        /ceo@contoso\.com is not allowed: it is not on the OUTLOOK_SEND_AS_MAILBOXES list/
      );
      expect(error.message).not.toContain('team@contoso.com');
      expect(error.nextStep).toMatch(/final.*OUTLOOK_SEND_AS_MAILBOXES/s);
    });

    test('the signed-in mailbox and reads are not affected', () => {
      process.env.OUTLOOK_SEND_AS_MAILBOXES = 'team@contoso.com';
      expect(buildSendMailboxPrefix(null)).toBe('me');
      expect(buildMailboxPrefix('ceo@contoso.com')).toBe(
        'users/ceo@contoso.com'
      );
    });
  });

  test('sharedFrom sets from only for a shared mailbox', () => {
    expect(sharedFrom('team@contoso.com')).toEqual({
      emailAddress: { address: 'team@contoso.com' },
    });
    expect(sharedFrom(null)).toBeUndefined();
  });
});
