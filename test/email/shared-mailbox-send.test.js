/**
 * Sending and drafting as a shared mailbox (OUTLOOK_SHARED_MAILBOX=send).
 *
 * `send-email` and every `draft` action take `sharedMailbox` (no `email`
 * alias on these tools, #422): the request goes to `users/{mailbox}/...` so the sent copy and
 * drafts live in that mailbox, and `from` is set to its address. Every other
 * mode refuses before any request, dry runs included. The recipient
 * allowlist, session limits, dryRun and checkRecipients behave as they do for
 * the signed-in user's own mailbox.
 *
 * Modules are reloaded per test so each one starts with fresh rate-limit
 * counters and its own shared-mailbox mode.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const SHARED = 'shared@contoso.com';
const ENV_KEYS = [
  'OUTLOOK_ALLOWED_RECIPIENTS',
  'OUTLOOK_MAX_DRAFT_PER_SESSION',
  'OUTLOOK_MAX_SEND_EMAIL_PER_SESSION',
  'OUTLOOK_MAX_EMAILS_PER_SESSION',
  'OUTLOOK_SEND_AS_MAILBOXES',
];
const DRAFT_ACTIONS = [
  'create',
  'update',
  'send',
  'delete',
  'reply',
  'reply-all',
  'forward',
];
const FROM_SHARED = { emailAddress: { address: SHARED } };
const recipient = (address) => ({ emailAddress: { address } });
const SEND_ARGS = {
  to: 'someone@example.com',
  subject: 'Barcodes',
  body: 'Hello from the team.',
};

let handleSendEmail;
let handleDraft;
let callGraphAPI;
let ensureAuthenticated;
let config;
let savedEnv;

/** Reload the modules with OUTLOOK_SHARED_MAILBOX parsed as `mode`. */
function load(mode) {
  jest.resetModules();
  config = require('../../config');
  config.SHARED_MAILBOX_MODE = mode;
  handleSendEmail = require('../../email/send');
  handleDraft = require('../../email/draft');
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
}

/** A Graph failure as utils/graph-api.js reports it. */
function graphError(status, code) {
  const error = new Error(
    `API call failed with status ${status}: {"error":{"code":"${code}"}}`
  );
  error.status = status;
  error.graphCode = code;
  return error;
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  jest.spyOn(console, 'error').mockImplementation();
  load('send');
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  console.error.mockRestore();
});

// ──────────────────────────────────────────────────
// The opt-in
// ──────────────────────────────────────────────────
describe('refused before any request unless OUTLOOK_SHARED_MAILBOX=send', () => {
  test.each(['off', 'read', 'readwrite'])(
    'mode %s: send-email refuses, dry runs included',
    async (mode) => {
      load(mode);
      for (const dryRun of [false, true]) {
        const result = await handleSendEmail({
          ...SEND_ARGS,
          sharedMailbox: SHARED,
          dryRun,
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('OUTLOOK_SHARED_MAILBOX=send');
        expect(result.content[0].text).toContain('Email not sent');
      }
      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(ensureAuthenticated).not.toHaveBeenCalled();
    }
  );

  test.each(['off', 'read', 'readwrite'])(
    'mode %s: every draft action refuses',
    async (mode) => {
      load(mode);
      for (const action of DRAFT_ACTIONS) {
        const result = await handleDraft({
          action,
          id: 'msg-1',
          to: 'someone@example.com',
          sharedMailbox: SHARED,
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(
          mode === 'off'
            ? 'Shared-mailbox support is turned off'
            : 'OUTLOOK_SHARED_MAILBOX=send'
        );
        expect(result.content[0].text).toContain('Nothing was changed');
      }
      expect(callGraphAPI).not.toHaveBeenCalled();
      expect(ensureAuthenticated).not.toHaveBeenCalled();
    }
  );

  test('mode readwrite: draft create dry run refuses too', async () => {
    load('readwrite');
    const result = await handleDraft({
      action: 'create',
      sharedMailbox: SHARED,
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test.each(['off', 'send'])(
    'mode %s without sharedMailbox: me/sendMail, no from',
    async (mode) => {
      load(mode);
      callGraphAPI.mockResolvedValue({});
      const result = await handleSendEmail(SEND_ARGS);
      expect(result.isError).toBeUndefined();
      const [, method, path, payload] = callGraphAPI.mock.calls[0];
      expect([method, path]).toEqual(['POST', 'me/sendMail']);
      expect(payload.message.from).toBeUndefined();
    }
  );

  test.each(['', '  ', 'me'])(
    'a sharedMailbox of %p is refused, never sent as the user',
    async (value) => {
      const sent = await handleSendEmail({
        ...SEND_ARGS,
        sharedMailbox: value,
        email: SHARED,
      });
      expect(sent.isError).toBe(true);
      expect(sent.content[0].text).toContain('does not name a shared mailbox');
      for (const action of DRAFT_ACTIONS) {
        const drafted = await handleDraft({
          action,
          id: 'msg-1',
          sharedMailbox: value,
        });
        expect(drafted.isError).toBe(true);
      }
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('an invalid address is refused before any request', async () => {
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: 'shared@contoso.com/messages',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid mailbox');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────────
// send-email
// ──────────────────────────────────────────────────
describe('send-email as a shared mailbox', () => {
  test('posts to users/{mailbox}/sendMail with from set and the sent copy kept', async () => {
    callGraphAPI.mockResolvedValue({});
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`From: ${SHARED}`);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    const [, method, path, payload] = callGraphAPI.mock.calls[0];
    expect(method).toBe('POST');
    expect(path).toBe(`users/${SHARED}/sendMail`);
    expect(payload.message.from).toEqual(FROM_SHARED);
    expect(payload.saveToSentItems).toBe(true);
  });

  test('a failed recipient check is an error in a dry run too', async () => {
    callGraphAPI.mockRejectedValue(graphError(503, 'ServiceUnavailable'));
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
      checkRecipients: true,
      dryRun: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Email not sent: the recipient check failed'
    );
    expect(callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
      `users/${SHARED}/getMailTips`,
    ]);
  });

  test('dryRun previews the shared sender and sends nothing', async () => {
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
      dryRun: true,
    });
    expect(result.content[0].text).toContain('Email NOT sent');
    expect(result.content[0].text).toContain(`From: ${SHARED}`);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('the recipient allowlist refuses before any request', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'example.com';
    const result = await handleSendEmail({
      ...SEND_ARGS,
      to: 'outsider@elsewhere.test',
      sharedMailbox: SHARED,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('the session limit counts shared sends', async () => {
    process.env.OUTLOOK_MAX_SEND_EMAIL_PER_SESSION = '1';
    callGraphAPI.mockResolvedValue({});
    const args = { ...SEND_ARGS, sharedMailbox: SHARED };
    expect((await handleSendEmail(args)).isError).toBeUndefined();
    const second = await handleSendEmail(args);
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain('Rate limit reached');
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  test('checkRecipients still refuses a flagged recipient', async () => {
    callGraphAPI.mockImplementation((_t, _m, path) =>
      path === `users/${SHARED}/getMailTips`
        ? Promise.resolve({
            value: [
              {
                emailAddress: { address: 'someone@example.com' },
                externalMemberCount: 0,
                recipientScope: 'external',
              },
            ],
          })
        : Promise.resolve({})
    );
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
      checkRecipients: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Email not sent');
    expect(
      callGraphAPI.mock.calls.some(([, , path]) => path.endsWith('/sendMail'))
    ).toBe(false);
  });

  test.each([
    [403, 'ErrorAccessDenied'],
    [400, 'ErrorSendAsDenied'],
  ])(
    'a %i %s explains Full Access, Send As and Send on Behalf',
    async (status, code) => {
      callGraphAPI.mockRejectedValue(graphError(status, code));
      const result = await handleSendEmail({
        ...SEND_ARGS,
        sharedMailbox: SHARED,
      });
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toContain(SHARED);
      expect(text).toContain('Full Access');
      expect(text).toContain('Send As');
      expect(text).toContain('Send on Behalf');
      expect(text).toContain('Mail.Send.Shared');
    }
  );

  test('a block on the account is not reported as a missing permission', async () => {
    callGraphAPI.mockRejectedValue(
      graphError(403, 'ErrorMessageSubmissionBlocked')
    );
    const results = [
      await handleSendEmail({ ...SEND_ARGS, sharedMailbox: SHARED }),
      await handleDraft({ action: 'send', id: 'd-1', sharedMailbox: SHARED }),
    ];
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'Microsoft blocked this account'
      );
      expect(result.content[0].text).not.toContain('Full Access');
    }
  });

  test('a 403 from the shared recipient check gives the same guidance, not "retry"', async () => {
    callGraphAPI.mockRejectedValue(graphError(403, 'ErrorAccessDenied'));
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
      checkRecipients: true,
    });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('Email not sent: the recipient check failed');
    expect(text).toContain('checking recipients');
    expect(text).toContain('Full Access');
    expect(text).not.toContain('Retry the call');
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
    expect(callGraphAPI.mock.calls[0][2]).toBe(`users/${SHARED}/getMailTips`);
  });

  test('a 403 from the own recipient check keeps the generic error', async () => {
    callGraphAPI.mockRejectedValue(graphError(403, 'ErrorAccessDenied'));
    const result = await handleSendEmail({
      ...SEND_ARGS,
      checkRecipients: true,
    });
    const text = result.content[0].text;
    expect(text).toContain('Microsoft Graph refused this mail tips request');
    expect(text).toContain('A 403 is a permission or policy decision');
    expect(text).not.toContain('Full Access');
  });

  test('a 403 on the own mailbox keeps the plain error', async () => {
    callGraphAPI.mockRejectedValue(graphError(403, 'ErrorAccessDenied'));
    const result = await handleSendEmail(SEND_ARGS);
    expect(result.content[0].text).toContain(
      'Microsoft Graph refused this send'
    );
    expect(result.content[0].text).not.toContain('Send As');
  });
});

// ──────────────────────────────────────────────────
// draft
// ──────────────────────────────────────────────────
describe('draft as a shared mailbox', () => {
  const draft = {
    id: 'draft-1',
    isDraft: true,
    subject: 'Barcodes',
    toRecipients: [recipient('someone@example.com')],
    ccRecipients: [],
    bccRecipients: [],
    from: FROM_SHARED,
  };

  /** GET returns `draft`; anything else returns `other`. */
  function graph(other = draft) {
    callGraphAPI.mockImplementation((_t, method) =>
      Promise.resolve(method === 'GET' ? draft : other)
    );
  }
  const calls = () =>
    callGraphAPI.mock.calls.map(([, method, path]) => `${method} ${path}`);

  test('create saves into the shared Drafts with from set', async () => {
    graph();
    const result = await handleDraft({
      action: 'create',
      sharedMailbox: SHARED,
      to: 'someone@example.com',
      subject: 'Barcodes',
      body: 'Hello',
    });
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual([`POST users/${SHARED}/messages`]);
    expect(callGraphAPI.mock.calls[0][3].from).toEqual(FROM_SHARED);
  });

  test('create dry run shows the shared sender and saves nothing', async () => {
    const result = await handleDraft({
      action: 'create',
      sharedMailbox: SHARED,
      to: 'someone@example.com',
      subject: 'Barcodes',
      body: 'Hello',
      dryRun: true,
    });
    expect(result.content[0].text).toContain('Draft NOT saved');
    expect(result.content[0].text).toContain(`From: ${SHARED}`);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('update looks the draft up and patches it in the shared mailbox', async () => {
    graph();
    await handleDraft({
      action: 'update',
      sharedMailbox: SHARED,
      id: 'draft-1',
      subject: 'New subject',
    });
    expect(calls()).toEqual([
      `GET users/${SHARED}/messages/draft-1`,
      `PATCH users/${SHARED}/messages/draft-1`,
    ]);
    // An update as the shared mailbox sets From back to it.
    expect(callGraphAPI.mock.calls[1][3].from).toEqual(FROM_SHARED);
  });

  test.each([
    ['another sender', { emailAddress: { address: 'ceo@contoso.com' } }],
    ['no sender', undefined],
  ])('send refuses a draft from %s', async (_label, from) => {
    // The draft is not found through another mailbox's address.
    callGraphAPI.mockImplementation((_t, _m, path) =>
      path.startsWith(`users/${SHARED}/`)
        ? Promise.resolve({ ...draft, from })
        : Promise.reject(graphError(404, 'ErrorItemNotFound'))
    );
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Draft not sent: it is from');
    expect(result.content[0].text).toContain(
      `draft action=update sharedMailbox=${SHARED} id=draft-1`
    );
    expect(calls()).toEqual([
      `GET users/${SHARED}/messages/draft-1`,
      ...(from ? ['GET users/ceo@contoso.com/messages/draft-1'] : []),
    ]);
    expect(callGraphAPI.mock.calls[0][4].$select).toContain('from');
  });

  // Live (#422): Graph stores the primary address in `from` even when the
  // mailbox was named by an alias.
  test('send accepts a From that names the same mailbox by another address', async () => {
    const primary = { emailAddress: { address: 'primary@contoso.com' } };
    callGraphAPI.mockImplementation((_t, method) =>
      Promise.resolve(method === 'GET' ? { ...draft, from: primary } : {})
    );
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBeUndefined();
    expect(calls()).toEqual([
      `GET users/${SHARED}/messages/draft-1`,
      'GET users/primary@contoso.com/messages/draft-1',
      `GET users/${SHARED}/messages/draft-1`,
      `POST users/${SHARED}/messages/draft-1/send`,
    ]);
  });

  test('a failed From look-up is an error, not a refusal or a send', async () => {
    callGraphAPI.mockImplementation((_t, _m, path) =>
      path.startsWith(`users/${SHARED}/`)
        ? Promise.resolve({
            ...draft,
            from: { emailAddress: { address: 'primary@contoso.com' } },
          })
        : Promise.reject(graphError(503, 'ServiceUnavailable'))
    );
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('Draft not sent: it is from');
    expect(calls()).not.toContain(`POST users/${SHARED}/messages/draft-1/send`);
  });

  test('a From that is not a plain address is refused without a look-up', async () => {
    callGraphAPI.mockResolvedValue({
      ...draft,
      from: { emailAddress: { address: 'x@y.test/../me' } },
    });
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual([`GET users/${SHARED}/messages/draft-1`]);
  });

  test('send accepts the shared From in another case', async () => {
    callGraphAPI.mockImplementation((_t, method) =>
      Promise.resolve(
        method === 'GET'
          ? {
              ...draft,
              from: { emailAddress: { address: SHARED.toUpperCase() } },
            }
          : {}
      )
    );
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBeUndefined();
  });

  test('create with a failed recipient check saves nothing, dry run or not', async () => {
    callGraphAPI.mockRejectedValue(graphError(503, 'ServiceUnavailable'));
    for (const dryRun of [false, true]) {
      const result = await handleDraft({
        action: 'create',
        sharedMailbox: SHARED,
        to: 'someone@example.com',
        subject: 'Barcodes',
        checkRecipients: true,
        dryRun,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'Draft not saved: the recipient check failed'
      );
    }
    expect(calls()).toEqual([
      `POST users/${SHARED}/getMailTips`,
      `POST users/${SHARED}/getMailTips`,
    ]);
  });

  test('send re-checks and sends from the shared mailbox', async () => {
    graph({});
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`Sent Items of ${SHARED}`);
    expect(calls()).toEqual([
      `GET users/${SHARED}/messages/draft-1`,
      `POST users/${SHARED}/messages/draft-1/send`,
    ]);
  });

  test('send refuses a recipient the allowlist does not allow', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    graph({});
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual([`GET users/${SHARED}/messages/draft-1`]);
    // The follow-up hint must address the shared draft, not your own Drafts.
    expect(result.content[0].text).toContain(
      `still in the Drafts of ${SHARED}`
    );
    expect(result.content[0].text).toContain(
      `draft action=update sharedMailbox=${SHARED}`
    );
  });

  test('send shares the send-email session limit', async () => {
    process.env.OUTLOOK_MAX_SEND_EMAIL_PER_SESSION = '1';
    graph({});
    await handleSendEmail({ ...SEND_ARGS, sharedMailbox: SHARED });
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Rate limit reached');
  });

  test('delete looks the draft up and deletes it in the shared mailbox', async () => {
    graph({});
    await handleDraft({
      action: 'delete',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(calls()).toEqual([
      `GET users/${SHARED}/messages/draft-1`,
      `DELETE users/${SHARED}/messages/draft-1`,
    ]);
  });

  test.each([
    ['reply', 'createReply'],
    ['reply-all', 'createReplyAll'],
  ])(
    '%s drafts on the shared message, from the shared address',
    async (action, endpoint) => {
      graph({ ...draft, id: 'reply-1' });
      const result = await handleDraft({
        action,
        sharedMailbox: SHARED,
        id: 'msg-1',
        comment: 'Thanks!',
      });
      expect(result.isError).toBeUndefined();
      const [, method, path, body] = callGraphAPI.mock.calls[0];
      expect(`${method} ${path}`).toBe(
        `POST users/${SHARED}/messages/msg-1/${endpoint}`
      );
      expect(body).toEqual({
        comment: 'Thanks!',
        message: { from: FROM_SHARED },
      });
    }
  );

  test('reply with a body keeps the body next to from', async () => {
    graph({ ...draft, id: 'reply-1' });
    await handleDraft({
      action: 'reply',
      sharedMailbox: SHARED,
      id: 'msg-1',
      body: 'Thanks!',
    });
    const body = callGraphAPI.mock.calls[0][3];
    expect(body.message.from).toEqual(FROM_SHARED);
    expect(body.message.body.content).toBe('Thanks!');
  });

  test('a reply-all to a blocked recipient is deleted in the shared mailbox', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    graph({ ...draft, id: 'reply-1' });
    const result = await handleDraft({
      action: 'reply-all',
      sharedMailbox: SHARED,
      id: 'msg-1',
    });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual([
      `POST users/${SHARED}/messages/msg-1/createReplyAll`,
      `DELETE users/${SHARED}/messages/reply-1`,
    ]);
    // The suggested alternatives must stay in the shared mailbox.
    expect(result.content[0].text).toContain(
      `draft action=create addressed to them, both with sharedMailbox=${SHARED}`
    );
  });

  test('the user chooses who to reply to in their own mailbox', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    graph({ ...draft, id: 'reply-1' });
    const result = await handleDraft({ action: 'reply-all', id: 'msg-1' });
    expect(result.content[0].text).toMatch(
      /The user can choose.*draft action=reply just to the sender if allowed, or draft action=create addressed to them\)/
    );
    expect(result.content[0].text).not.toContain('sharedMailbox=');
  });

  test('a blocked reply whose cleanup fails names the shared mailbox in the delete hint', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    callGraphAPI.mockImplementation((_t, method) =>
      method === 'DELETE'
        ? Promise.reject(graphError(503, 'ServiceUnavailable'))
        : Promise.resolve({ ...draft, id: 'reply-1' })
    );
    const result = await handleDraft({
      action: 'reply',
      sharedMailbox: SHARED,
      id: 'msg-1',
    });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain(`may still be in the Drafts of ${SHARED}`);
    expect(text).toContain(
      `draft action=delete id=reply-1 sharedMailbox=${SHARED}`
    );
  });

  test('the same cleanup hint for your own mailbox is unchanged', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    callGraphAPI.mockImplementation((_t, method) =>
      method === 'DELETE'
        ? Promise.reject(graphError(503, 'ServiceUnavailable'))
        : Promise.resolve({ ...draft, id: 'reply-1' })
    );
    const result = await handleDraft({ action: 'reply', id: 'msg-1' });
    const text = result.content[0].text;
    expect(text).toContain('may still be in Drafts with ID');
    expect(text).toContain('draft action=delete id=reply-1 (or in Outlook)');
  });

  test('forward drafts on the shared message, from the shared address', async () => {
    graph({ ...draft, id: 'fwd-1' });
    await handleDraft({
      action: 'forward',
      sharedMailbox: SHARED,
      id: 'msg-1',
      to: 'someone@example.com',
    });
    const [, method, path, body] = callGraphAPI.mock.calls[0];
    expect(`${method} ${path}`).toBe(
      `POST users/${SHARED}/messages/msg-1/createForward`
    );
    expect(body.message.from).toEqual(FROM_SHARED);
    expect(body.toRecipients).toEqual([recipient('someone@example.com')]);
  });

  test('forward to a blocked recipient is refused before any request', async () => {
    process.env.OUTLOOK_ALLOWED_RECIPIENTS = 'partner.test';
    const result = await handleDraft({
      action: 'forward',
      sharedMailbox: SHARED,
      id: 'msg-1',
      to: 'someone@example.com',
    });
    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('a stale or non-draft id points the lookup at the shared mailbox', async () => {
    callGraphAPI.mockRejectedValue(graphError(404, 'ErrorItemNotFound'));
    let result = await handleDraft({
      action: 'send',
      id: 'draft-1',
      sharedMailbox: SHARED,
    });
    expect(result.content[0].text).toContain(
      `\`search-emails\` sharedMailbox=${SHARED} (folder=drafts for a draft)`
    );

    callGraphAPI.mockReset();
    callGraphAPI.mockResolvedValue({ id: 'msg-1', isDraft: false });
    result = await handleDraft({
      action: 'delete',
      id: 'msg-1',
      sharedMailbox: SHARED,
    });
    expect(result.content[0].text).toContain(
      `with folder=drafts sharedMailbox=${SHARED}.`
    );
  });

  test('a 403 on draft send explains Send As / Send on Behalf', async () => {
    callGraphAPI.mockImplementation((_t, method) =>
      method === 'GET'
        ? Promise.resolve(draft)
        : Promise.reject(graphError(403, 'ErrorSendAsDenied'))
    );
    const result = await handleDraft({
      action: 'send',
      sharedMailbox: SHARED,
      id: 'draft-1',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Send As');
    expect(result.content[0].text).toContain(SHARED);
  });
});

// ──────────────────────────────────────────────────
// Own mailbox and schema
// ──────────────────────────────────────────────────
describe('with send on but no sharedMailbox, drafts stay in your own mailbox', () => {
  test('create posts to me/messages without from', async () => {
    callGraphAPI.mockResolvedValue({ id: 'draft-1' });
    await handleDraft({ action: 'create', subject: 'Hi' });
    const [, method, path, body] = callGraphAPI.mock.calls[0];
    expect(`${method} ${path}`).toBe('POST me/messages');
    expect(body.from).toBeUndefined();
  });

  // The setting must not change your own drafts (#422): as in v3.14.4, the
  // draft is saved and the failed check is reported with it.
  test('create with a failed recipient check still saves in your own mailbox', async () => {
    callGraphAPI.mockImplementation((_t, _m, path) =>
      path.endsWith('getMailTips')
        ? Promise.reject(graphError(503, 'ServiceUnavailable'))
        : Promise.resolve({ id: 'd-1' })
    );
    const args = {
      action: 'create',
      to: 'someone@example.com',
      checkRecipients: true,
    };
    const result = await handleDraft(args);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Draft created');
    expect(result.content[0].text).toContain('Error getting mail tips');
    expect(callGraphAPI.mock.calls.map((c) => c[2])).toEqual([
      'me/getMailTips',
      'me/messages',
    ]);
    const preview = await handleDraft({ ...args, dryRun: true });
    expect(preview.isError).toBeUndefined();
    expect(preview.content[0].text).toContain('Draft NOT saved');
  });

  test('create with empty tips (personal account) still saves', async () => {
    callGraphAPI.mockImplementation((_t, _m, path) =>
      Promise.resolve(
        path.endsWith('getMailTips') ? { value: [] } : { id: 'd-1' }
      )
    );
    const result = await handleDraft({
      action: 'create',
      to: 'someone@example.com',
      checkRecipients: true,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('No mail tips returned');
  });

  test('reply without comment or body still posts no body', async () => {
    callGraphAPI.mockResolvedValue({ id: 'reply-1' });
    await handleDraft({ action: 'reply', id: 'msg-1' });
    const [, method, path, body] = callGraphAPI.mock.calls[0];
    expect(`${method} ${path}`).toBe('POST me/messages/msg-1/createReply');
    expect(body).toBeNull();
  });

  test('a draft id not found hints at the mailbox it belongs to', async () => {
    callGraphAPI.mockRejectedValue(graphError(404, 'ErrorItemNotFound'));
    const result = await handleDraft({ action: 'send', id: 'draft-1' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('`sharedMailbox`');
  });

  test.each(['off', 'read', 'readwrite'])(
    'mode %s: that hint is left out, since the parameter would be refused',
    async (mode) => {
      load(mode);
      callGraphAPI.mockRejectedValue(graphError(404, 'ErrorItemNotFound'));
      const result = await handleDraft({ action: 'send', id: 'draft-1' });
      expect(result.content[0].text).toContain('Draft not found');
      expect(result.content[0].text).not.toContain('sharedMailbox');
    }
  );
});

describe('tool schemas take sharedMailbox, not an email alias', () => {
  const { TOOLS } = require('../../tools');
  const { coerceArgsAgainstSchema } = require('../../utils/schema-coerce');
  const check = (name, args) =>
    coerceArgsAgainstSchema(
      args,
      TOOLS.find((t) => t.name === name).inputSchema
    ).error;

  test.each([
    ['send-email', { ...SEND_ARGS, sharedMailbox: SHARED }],
    ['draft', { action: 'create', sharedMailbox: SHARED }],
  ])('%s accepts %o', (name, args) => {
    expect(check(name, args)).toBeFalsy();
  });

  // `email` reads like a recipient on a compose tool (#422).
  test.each([
    ['send-email', { ...SEND_ARGS, email: SHARED }],
    ['send-email', { ...SEND_ARGS, sharedMailbox: SHARED, email: 'b@x.test' }],
    ['draft', { action: 'reply', id: 'msg-1', email: SHARED }],
  ])('%s refuses %o', (name, args) => {
    expect(check(name, args)).toBeTruthy();
  });
});

describe('OUTLOOK_SEND_AS_MAILBOXES', () => {
  beforeEach(() => {
    process.env.OUTLOOK_SEND_AS_MAILBOXES = SHARED.toUpperCase();
  });

  test('a listed mailbox sends, in any case', async () => {
    callGraphAPI.mockResolvedValue({});
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
    });
    expect(result.isError).toBeUndefined();
    expect(callGraphAPI.mock.calls[0][2]).toBe(`users/${SHARED}/sendMail`);
  });

  test('an unlisted mailbox is refused before any request, everywhere', async () => {
    const other = 'ceo@contoso.com';
    const results = [
      await handleSendEmail({ ...SEND_ARGS, sharedMailbox: other }),
      await handleSendEmail({
        ...SEND_ARGS,
        sharedMailbox: other,
        dryRun: true,
      }),
      await handleDraft({
        action: 'create',
        sharedMailbox: other,
        dryRun: true,
      }),
    ];
    for (const action of DRAFT_ACTIONS) {
      results.push(
        await handleDraft({
          action,
          id: 'msg-1',
          to: 'someone@example.com',
          sharedMailbox: other,
        })
      );
    }
    for (const result of results) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'not on the OUTLOOK_SEND_AS_MAILBOXES list'
      );
      expect(result.content[0].text).not.toContain(SHARED.toUpperCase());
    }
    expect(callGraphAPI).not.toHaveBeenCalled();
    expect(ensureAuthenticated).not.toHaveBeenCalled();
  });

  test.each([
    ['blank counts as unset', '   ', undefined],
    ['no address refuses all', ' , ', true],
  ])('%s', async (_label, value, isError) => {
    process.env.OUTLOOK_SEND_AS_MAILBOXES = value;
    callGraphAPI.mockResolvedValue({});
    const result = await handleSendEmail({
      ...SEND_ARGS,
      sharedMailbox: SHARED,
    });
    expect(result.isError).toBe(isError);
  });

  test('your own mailbox is not affected', async () => {
    callGraphAPI.mockResolvedValue({});
    const result = await handleSendEmail(SEND_ARGS);
    expect(result.isError).toBeUndefined();
    expect(callGraphAPI.mock.calls[0][2]).toBe('me/sendMail');
  });
});

describe('handleGetMailTips mailbox argument', () => {
  test.each([
    ['omitted', undefined],
    ['an empty object', {}],
    ['the own-mailbox resolution', { prefix: 'me', sharedMailbox: null }],
  ])('%s checks as the signed-in user', async (_label, mailbox) => {
    const { handleGetMailTips } = require('../../email/mail-tips');
    callGraphAPI.mockResolvedValue({ value: [] });
    await handleGetMailTips({ recipients: ['someone@example.com'] }, mailbox);
    expect(callGraphAPI.mock.calls[0][2]).toBe('me/getMailTips');
  });
});
