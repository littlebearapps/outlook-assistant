/**
 * Stray commas in recipient strings are dropped once, so the addresses
 * checked, sent, saved and counted are the same. A blank string on draft
 * update still clears a list; a non-blank value with no address does not.
 * The second half runs through the dispatcher, and compares the plugin
 * hook's prompt with what is sent (#577).
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const handleSendEmail = require('../../email/send');
const handleDraft = require('../../email/draft');
const { handleGetMailTips } = require('../../email/mail-tips');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const {
  preToolUse,
} = require('../../plugins/outlook-assistant/hooks/outlook-gate');

const dispatch = createRequestHandler(TOOLS);
const person = (address) => ({ emailAddress: { address } });

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockResolvedValue({});
});

afterEach(() => {
  console.error.mockRestore();
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
});

const callsTo = (method, suffix) =>
  callGraphAPI.mock.calls.filter(
    ([, m, path]) => m === method && path.endsWith(suffix)
  );

const call = (name, args) =>
  dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
const draftCall = (args) => call('draft', args);

describe('send-email recipient lists', () => {
  test('drops empty entries before checking, sending and counting', async () => {
    callGraphAPI.mockImplementation((_token, _method, path) => {
      if (path === 'me/getMailTips') {
        return Promise.resolve({
          value: [
            {
              emailAddress: { address: 'a@example.com' },
              mailboxFullStatus: false,
            },
            {
              emailAddress: { address: 'b@example.com' },
              mailboxFullStatus: false,
            },
            {
              emailAddress: { address: 'c@example.com' },
              mailboxFullStatus: false,
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const result = await handleSendEmail({
      to: ' a@example.com, ,',
      cc: 'b@example.com, ',
      bcc: ',c@example.com,,',
      subject: 'Hi',
      body: 'Hello',
      checkRecipients: true,
    });

    expect(result.isError).toBeUndefined();
    expect(callsTo('POST', '/getMailTips')[0][3].EmailAddresses).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
    const message = callsTo('POST', '/sendMail')[0][3].message;
    expect(message.toRecipients).toEqual([person('a@example.com')]);
    expect(message.ccRecipients).toEqual([person('b@example.com')]);
    expect(message.bccRecipients).toEqual([person('c@example.com')]);
    expect(result.content[0].text).toContain('Recipients: 1 + 1 CC + 1 BCC');
  });

  test.each(['   ', ',', ' , '])(
    'refuses to=%j with no address, dry run included',
    async (to) => {
      const result = await handleSendEmail({
        to,
        subject: 'Hi',
        body: 'Hello',
        dryRun: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(
        /^Recipient \(to\) is required\.\n\nNext step: /
      );
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );
});

describe('draft recipient lists', () => {
  test('create drops empty entries', async () => {
    callGraphAPI.mockResolvedValue({
      id: 'd-1',
      toRecipients: [person('a@example.com')],
      ccRecipients: [person('b@example.com')],
    });
    const result = await handleDraft({
      action: 'create',
      to: 'a@example.com, ',
      cc: ',b@example.com,,',
      subject: 'Hi',
      body: 'Hello',
    });
    expect(result.isError).toBeUndefined();
    const body = callsTo('POST', '/messages')[0][3];
    expect(body.toRecipients).toEqual([person('a@example.com')]);
    expect(body.ccRecipients).toEqual([person('b@example.com')]);
  });

  test('update drops empty entries instead of sending them', async () => {
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve(
        method === 'GET'
          ? { id: 'd-1', isDraft: true }
          : { id: 'd-1', toRecipients: [person('a@example.com')] }
      )
    );
    const result = await handleDraft({
      action: 'update',
      id: 'd-1',
      to: 'a@example.com,, b@example.com,',
    });
    expect(result.isError).toBeUndefined();
    expect(callsTo('PATCH', '/messages/d-1')[0][3]).toEqual({
      toRecipients: [person('a@example.com'), person('b@example.com')],
    });
  });

  test.each([',', ' , ', ', ,'])(
    'update refuses to=%j instead of clearing',
    async (value) => {
      const result = await handleDraft({
        action: 'update',
        id: 'd-1',
        to: value,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'Recipient list (to) has no email address.'
      );
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('update still clears a list with an empty string', async () => {
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve(
        method === 'GET' ? { id: 'd-1', isDraft: true } : { id: 'd-1' }
      )
    );
    const { isError } = await draftCall({
      action: 'update',
      id: 'd-1',
      to: '',
    });
    expect(isError).toBeUndefined();
    expect(callsTo('PATCH', '/messages/d-1')[0][3]).toEqual({
      toRecipients: [],
    });
  });

  test('forward drops empty entries', async () => {
    callGraphAPI.mockImplementation((_token, method, path) => {
      if (path.endsWith('/createForward')) {
        return Promise.resolve({
          id: 'd-2',
          toRecipients: [person('a@example.com')],
        });
      }
      if (method === 'PATCH') {
        return Promise.resolve({
          id: 'd-2',
          toRecipients: [person('a@example.com')],
        });
      }
      return Promise.resolve({});
    });
    const result = await handleDraft({
      action: 'forward',
      id: 'm-1',
      to: 'a@example.com, ',
    });
    expect(result.isError).toBeUndefined();
    expect(callsTo('POST', '/createForward')[0][3].toRecipients).toEqual([
      person('a@example.com'),
    ]);
  });
});

test('mail-tips check drops empty entries', async () => {
  callGraphAPI.mockResolvedValue({ value: [] });
  await handleGetMailTips({ recipients: 'a@example.com,, b@example.com,' });
  expect(callGraphAPI).toHaveBeenCalledWith(
    'test_token',
    'POST',
    'me/getMailTips',
    expect.objectContaining({
      EmailAddresses: ['a@example.com', 'b@example.com'],
    })
  );
});

const SEND = { to: 'a@example.com', subject: 'Hi', body: 'Hello' };
const textOf = (result) => result.content[0].text;
const addresses = (list) => (list || []).map((r) => r.emailAddress.address);
const listsOf = (message) => ({
  to: addresses(message.toRecipients),
  cc: addresses(message.ccRecipients),
  bcc: addresses(message.bccRecipients),
});

describe('send-email through the dispatcher', () => {
  test.each([false, true])(
    'refuses a to with no address, dryRun=%j',
    async (dryRun) => {
      for (const to of ['   ', ',', ' , ,']) {
        const result = await call('send-email', { ...SEND, to, dryRun });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(
          /^Recipient \(to\) is required\.\n\nNext step: Pass at least one/
        );
      }
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['cc', false],
    ['cc', true],
    ['bcc', false],
    ['bcc', true],
  ])('refuses %s="," like draft does, dryRun=%j', async (field, dryRun) => {
    const result = await call('send-email', {
      ...SEND,
      [field]: ' , ',
      dryRun,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Recipient list (${field}) has no email address.\n\nNext step: Pass one or more addresses in ${field}, or leave it out.`
    );
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('a blank cc or bcc counts as left out', async () => {
    const result = await call('send-email', { ...SEND, cc: '', bcc: '  ' });
    expect(result.isError).toBeUndefined();
    const { message } = callsTo('POST', '/sendMail')[0][3];
    expect(message.ccRecipients).toBeUndefined();
    expect(message.bccRecipients).toBeUndefined();
    expect(textOf(result)).toMatch(/^Recipients: 1$/m);
  });

  test('a dry run lists only the addresses', async () => {
    const result = await call('send-email', {
      ...SEND,
      to: ',a@example.com,, b@example.com, ',
      cc: 'c@example.com,',
      dryRun: true,
    });
    expect(textOf(result)).toMatch(/^To: a@example\.com, b@example\.com$/m);
    expect(textOf(result)).toMatch(/^CC: c@example\.com$/m);
    expect(textOf(result)).not.toMatch(/^BCC:/m);
  });
});

describe('draft through the dispatcher', () => {
  test.each([
    ['create', { subject: 'Hi' }],
    ['create', { subject: 'Hi', dryRun: true }],
    ['update', { id: 'd-1' }],
    ['reply', { id: 'm-1' }],
    ['reply-all', { id: 'm-1' }],
    ['forward', { id: 'm-1', to: 'a@example.com' }],
  ])('%s %j refuses a "," list before any request', async (action, args) => {
    for (const field of ['to', 'cc', 'bcc']) {
      const result = await draftCall({ action, ...args, [field]: ', ' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(`(${field})`);
      expect(textOf(result)).toMatch(/\n\nNext step: Pass .* address/);
    }
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('the update refusal says how to keep or clear the list', async () => {
    const result = await draftCall({ action: 'update', id: 'd-1', cc: ',' });
    expect(textOf(result)).toBe(
      'Recipient list (cc) has no email address.\n\nNext step: Pass one or more addresses in cc, leave it out to keep the list as it is, or pass "" to clear it.'
    );
  });

  test.each(['', '  ', ','])(
    'forward to=%j is refused, and never told to leave it out',
    async (to) => {
      const result = await draftCall({ action: 'forward', id: 'm-1', to });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(
        /^Forward recipient \(to\) is required for forward\.\n\nNext step: Pass at least one/
      );
      expect(textOf(result)).not.toContain('leave it out');
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each(['  ', ''])('update with bcc=%j clears only bcc', async (bcc) => {
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve(
        method === 'GET' ? { id: 'd-1', isDraft: true } : { id: 'd-1' }
      )
    );
    const result = await draftCall({ action: 'update', id: 'd-1', bcc });
    expect(textOf(result)).toContain('**Bcc**: none (cleared)');
    expect(callsTo('PATCH', '/messages/d-1')[0][3]).toEqual({
      bccRecipients: [],
    });
  });

  /** A Graph whose new replies are already addressed to the original's people. */
  const answerReply = () =>
    callGraphAPI.mockImplementation((_token, method, path, body) =>
      Promise.resolve(
        path.endsWith('/createReply') || path.endsWith('/createReplyAll')
          ? {
              id: 'd-3',
              '@odata.etag': 'W/"1"',
              toRecipients: [person('sender@example.com')],
              ccRecipients: [person('team@example.com')],
              bccRecipients: [],
            }
          : { id: 'd-3', ...(method === 'PATCH' ? body : {}) }
      )
    );

  test.each([
    ['reply', undefined],
    ['reply', 'example.com'],
    ['reply-all', undefined],
    ['reply-all', 'example.com'],
  ])(
    '%s adds only the addresses given, allowlist %j',
    async (action, allowlist) => {
      if (allowlist) process.env.OUTLOOK_ALLOWED_RECIPIENTS = allowlist;
      answerReply();
      const result = await draftCall({
        action,
        id: 'm-1',
        comment: 'Thanks',
        to: 'a@example.com, ',
        cc: ' ,b@example.com,,c@example.com',
        bcc: '  ',
      });
      expect(result.isError).toBeUndefined();
      const [patch, ...others] = callsTo('PATCH', '/messages/d-3');
      expect(others).toEqual([]);
      expect(patch[3]).toEqual({
        toRecipients: [person('sender@example.com'), person('a@example.com')],
        ccRecipients: [
          person('team@example.com'),
          person('b@example.com'),
          person('c@example.com'),
        ],
      });
      expect(textOf(result)).toContain(
        '**To**: sender@example.com, a@example.com\n'
      );
    }
  );
});

describe('people already on a new reply draft', () => {
  // Graph keeps a recipient with a name and no address (live, Dec 2026), and
  // the PATCH replaces the whole list, so leaving one out would remove it.
  test.each(['reply', 'reply-all'])(
    '%s sends one with only a name back unchanged',
    async (action) => {
      const existing = [
        { emailAddress: { name: 'Front Desk' } },
        { emailAddress: { name: 'Night Desk' } },
        person('sender@example.com'),
      ];
      callGraphAPI.mockImplementation((_token, method, _path, body) =>
        Promise.resolve({
          id: 'd-3',
          '@odata.etag': 'W/"1"',
          toRecipients: existing,
          ccRecipients: [],
          bccRecipients: [],
          ...(method === 'PATCH' ? body : {}),
        })
      );
      const result = await draftCall({
        action,
        id: 'm-1',
        to: 'a@example.com,',
      });
      expect(result.isError).toBeUndefined();
      expect(callsTo('PATCH', '/messages/d-3')[0][3]).toEqual({
        toRecipients: [...existing, person('a@example.com')],
      });
    }
  );
});

describe('a stray comma with an allowlist set', () => {
  beforeEach(() => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
    callGraphAPI.mockImplementation((_token, method) =>
      Promise.resolve({ id: 'd-1', isDraft: method === 'GET' })
    );
  });
  const lists = { to: 'a@example.com,', cc: ',b@example.com', bcc: ' ' };

  test.each([
    ['send-email', { ...SEND, ...lists }],
    ['send-email', { ...SEND, ...lists, dryRun: true }],
    ['draft', { action: 'create', ...lists }],
    ['draft', { action: 'update', id: 'd-1', ...lists }],
    ['draft', { action: 'forward', id: 'm-1', ...lists }],
  ])('%s %j is not refused for an empty entry', async (tool, args) => {
    const result = await call(tool, args);
    expect(textOf(result)).not.toContain('not allowed');
    expect(result.isError).toBeUndefined();
  });

  test.each([
    ['send-email', SEND],
    ['draft', { action: 'create' }],
    ['draft', { action: 'update', id: 'd-1' }],
    ['draft', { action: 'reply', id: 'm-1' }],
    ['draft', { action: 'reply-all', id: 'm-1' }],
    ['draft', { action: 'forward', id: 'm-1' }],
  ])('%s %j still refuses the address after it', async (tool, args) => {
    const to = 'a@example.com,,x@other.test,';
    const result = await call(tool, { ...args, to });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Recipient not allowed: x@other\.test\. /);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe('lists given as an array', () => {
  const given = [' a@example.com', '', 'b@example.com '];

  test.each([
    ['an array', given],
    ['JSON text', JSON.stringify(given)],
    ['comma-separated text', given.join(',')],
  ])('get-mail-tips takes %s', async (_name, recipients) => {
    callGraphAPI.mockResolvedValue({ value: [] });
    const result = await call('get-mail-tips', { recipients });
    expect(result.isError).toBeUndefined();
    expect(callsTo('POST', '/getMailTips')[0][3].EmailAddresses).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
  });

  test.each([' ', ',', '[]', '[" "]', []].map((v) => [v]))(
    'get-mail-tips recipients=%j is refused with a next step',
    async (recipients) => {
      const result = await call('get-mail-tips', { recipients });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Next step: Pass at least one');
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['send-email', SEND],
    ['draft', { action: 'create' }],
  ])('%s refuses one before its handler', async (tool, args) => {
    for (const to of [given, JSON.stringify(given), '[null]']) {
      const result = await call(tool, { ...args, to });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('expected comma-separated string');
    }
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

describe("the plugin hook's prompt", () => {
  const prompt = (args) =>
    preToolUse(
      {
        tool_name: 'mcp__plugin_outlook-assistant_outlook__send-email',
        tool_input: args,
      },
      {}
    ).hookSpecificOutput.permissionDecisionReason;

  test.each([
    [{ to: 'a@example.com,' }],
    [{ to: ' ,a@example.com,, b@example.com , ' }],
    [{ to: 'a@example.com', cc: ',c@example.com,', bcc: 'd@example.com, ,' }],
    [{ to: 'a@example.com', cc: '', bcc: '  ' }],
  ])('%j names exactly who is sent it', async (lists) => {
    const args = { ...SEND, ...lists };
    expect((await call('send-email', args)).isError).toBeUndefined();
    const { to, cc, bcc } = listsOf(callsTo('POST', '/sendMail')[0][3].message);
    const named = [
      `to ${to.join(', ')}`,
      ...(cc.length ? [`cc ${cc.join(', ')}`] : []),
      ...(bcc.length ? [`bcc ${bcc.join(', ')}`] : []),
    ].join('; ');
    expect(prompt(args)).toContain(`Sends an email ${named}, subject «Hi»`);
  });

  test.each([undefined, null, '', '   ', 0, false])(
    'says a send with to=%j is refused, whoever is on cc',
    async (to) => {
      const args = { ...SEND, to, cc: 'b@example.com', bcc: 'c@example.com' };
      expect((await call('send-email', args)).isError).toBe(true);
      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(prompt(args)).toContain(
        'The server will refuse this and change nothing: to has no email address in it.'
      );
    }
  );

  test.each(['to', 'cc', 'bcc'])(
    'says a %s of only commas is refused, as the server does',
    async (field) => {
      const args = { ...SEND, [field]: ' ,, ' };
      expect((await call('send-email', args)).isError).toBe(true);
      expect(prompt(args)).toContain(
        `The server will refuse this and change nothing: ${field} has no email address in it.`
      );
    }
  );
});
