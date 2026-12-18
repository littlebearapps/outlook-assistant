/**
 * Sending as a shared mailbox (OUTLOOK_SHARED_MAILBOX=send).
 *
 * `send-email` takes `sharedMailbox` (alias `email`): the request goes to
 * `users/{mailbox}/...` so the sent copy lives in that mailbox, and `from`
 * is set to its address. Every other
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
];
const FROM_SHARED = { emailAddress: { address: SHARED } };
const SEND_ARGS = {
  to: 'someone@example.com',
  subject: 'Barcodes',
  body: 'Hello from the team.',
};

let handleSendEmail;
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

  test('without sharedMailbox nothing changes: me/sendMail, no from', async () => {
    load('off');
    callGraphAPI.mockResolvedValue({});
    const result = await handleSendEmail(SEND_ARGS);
    expect(result.isError).toBeUndefined();
    const [, method, path, payload] = callGraphAPI.mock.calls[0];
    expect([method, path]).toEqual(['POST', 'me/sendMail']);
    expect(payload.message.from).toBeUndefined();
  });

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

  test('the `email` alias works the same way', async () => {
    callGraphAPI.mockResolvedValue({});
    await handleSendEmail({ ...SEND_ARGS, email: SHARED });
    expect(callGraphAPI.mock.calls[0][2]).toBe(`users/${SHARED}/sendMail`);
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

describe('tool schemas accept the new parameter', () => {
  const { TOOLS } = require('../../tools');
  const { coerceArgsAgainstSchema } = require('../../utils/schema-coerce');

  test.each([
    ['send-email', { ...SEND_ARGS, sharedMailbox: SHARED }],
    ['send-email', { ...SEND_ARGS, email: SHARED }],
  ])('%s with %o', (name, args) => {
    const tool = TOOLS.find((t) => t.name === name);
    expect(coerceArgsAgainstSchema(args, tool.inputSchema).error).toBeFalsy();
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
