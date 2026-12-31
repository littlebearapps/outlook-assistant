const handleSendEmail = require('../../email/send');
const handleMarkAsRead = require('../../email/mark-as-read');
const handleReadEmail = require('../../email/read');
const {
  handleListAttachments,
  handleGetAttachmentContent,
} = require('../../email/attachments');
const { handleGetEmailHeaders } = require('../../email/headers');
const handleListEmailsDelta = require('../../email/delta');
const { handleGetMimeContent } = require('../../email/mime');
const { handleSearchByMessageId } = require('../../email/search');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const mockAccessToken = 'test_token';

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

// ──────────────────────────────────────────────────
// handleSendEmail
// ──────────────────────────────────────────────────
describe('handleSendEmail', () => {
  it('should send a basic email', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleSendEmail({
      to: 'user@example.com',
      subject: 'Test Subject',
      body: 'Hello, world!',
    });

    expect(result.content[0].text).toContain('Email sent successfully');
    expect(result.content[0].text).toContain('Test Subject');
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'POST',
      'me/sendMail',
      expect.objectContaining({
        message: expect.objectContaining({ subject: 'Test Subject' }),
      })
    );
  });

  it('should send with cc and bcc', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleSendEmail({
      to: 'user@example.com',
      cc: 'cc1@example.com,cc2@example.com',
      bcc: 'bcc@example.com',
      subject: 'With CC',
      body: 'Test',
    });

    expect(result.content[0].text).toContain('2 CC');
    expect(result.content[0].text).toContain('1 BCC');
  });

  it('should require to', async () => {
    const result = await handleSendEmail({ subject: 'Test', body: 'Test' });
    expect(result.content[0].text).toMatch(
      /^Recipient \(to\) is required\.\n\nNext step: /
    );
  });

  it('should require subject', async () => {
    const result = await handleSendEmail({
      to: 'user@example.com',
      body: 'Test',
    });
    expect(result.content[0].text).toBe('Subject is required.');
  });

  it('should require body', async () => {
    const result = await handleSendEmail({
      to: 'user@example.com',
      subject: 'Test',
    });
    expect(result.content[0].text).toBe('Body content is required.');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSendEmail({
      to: 'a@b.com',
      subject: 'Test',
      body: 'Test',
    });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 503: {"error":{"code":"ServiceUnavailable","message":"secret body text"}}'
        ),
        { status: 503, graphCode: 'ServiceUnavailable' }
      )
    );

    const result = await handleSendEmail({
      to: 'a@b.com',
      subject: 'Test',
      body: 'Test',
    });
    const text = result.content[0].text;
    expect(text).toMatch(/^Error sending email \(503 ServiceUnavailable\)\./);
    // A send may have gone through: check Sent Items before a retry (#408).
    expect(text).toContain('Sent Items');
    expect(text).not.toContain('secret body text');
  });

  // #408: "check Sent Items" only where the mail may have gone out.
  it.each([
    [502, 'BadGateway', /check Sent Items/],
    [408, 'RequestTimeout', /check Sent Items/],
    [429, 'TooManyRequests', /wait a minute/],
    [404, 'ErrorItemNotFound', /check the recipients/],
    [413, 'RequestEntityTooLarge', /size limit/],
    [400, 'ErrorSomethingElse', /policy \(DLP\) block is final/],
  ])('send %i: the next step fits the failure', async (status, code, step) => {
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error(`API call failed with status ${status}: {}`), {
        status,
        graphCode: code,
      })
    );

    const result = await handleSendEmail({
      to: 'a@b.com',
      subject: 'Test',
      body: 'Test',
    });

    expect(result.content[0].text).toMatch(step);
    if (status !== 502 && status !== 408) {
      expect(result.content[0].text).not.toContain('Sent Items');
    }
  });

  it('send: a network error says to check Sent Items', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('Network error during API call: reset'), {
        code: 'ETIMEDOUT',
      })
    );

    const result = await handleSendEmail({
      to: 'a@b.com',
      subject: 'Test',
      body: 'Test',
    });

    expect(result.content[0].text).toMatch(/check Sent Items/);
  });

  it('gives a curated next step for a known sendMail refusal, without the body', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 400: {"error":{"code":"ErrorInvalidRecipients","message":"secret body text"}}'
        ),
        { status: 400, graphCode: 'ErrorInvalidRecipients' }
      )
    );

    const result = await handleSendEmail({
      to: 'a@b.com',
      subject: 'Test',
      body: 'Test',
    });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('(400 ErrorInvalidRecipients)');
    expect(text).toContain('Next step: Check each recipient address');
    expect(text).not.toContain('secret body text');
  });
});

// ──────────────────────────────────────────────────
// handleMarkAsRead
// ──────────────────────────────────────────────────
describe('handleMarkAsRead', () => {
  it('should mark email as read', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleMarkAsRead({ id: 'msg-1' });

    expect(result.content[0].text).toContain('marked as read');
  });

  it('should mark email as unread', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleMarkAsRead({ id: 'msg-1', isRead: false });

    expect(result.content[0].text).toContain('marked as unread');
  });

  it('should require email ID', async () => {
    const result = await handleMarkAsRead({});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Email ID is required\./);
    // #376: say which parameter to use instead of stopping there.
    expect(result.content[0].text).toMatch(/Next step: Pass `id`/);
    expect(result.content[0].text).toMatch(/flag, unflag and complete/);
  });

  it('update-email mark-read with ids says mark-read takes one id (#376)', async () => {
    const { TOOLS } = require('../../tools');
    const tool = TOOLS.find((t) => t.name === 'update-email');
    for (const action of ['mark-read', 'mark-unread']) {
      const result = await tool.handler({ action, ids: ['a', 'b'] });
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain(`${action} takes one message \`id\`, not \`ids\``);
      expect(text).toMatch(/Next step: Pass `id`/);
      expect(text).toMatch(/flag, unflag and complete/);
    }
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should handle invalid mailbox error', async () => {
    callGraphAPI.mockRejectedValue(
      new Error("doesn't belong to the targeted mailbox")
    );

    const result = await handleMarkAsRead({ id: 'bad-id' });
    expect(result.content[0].text).toContain('invalid');
  });

  it('should handle UNAUTHORIZED error', async () => {
    callGraphAPI.mockRejectedValue(new Error('UNAUTHORIZED'));

    const result = await handleMarkAsRead({ id: 'msg-1' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('action=authenticate');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleMarkAsRead({ id: 'msg-1' });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle generic API error', async () => {
    callGraphAPI.mockRejectedValue(new Error('API Error'));

    const result = await handleMarkAsRead({ id: 'msg-1' });
    expect(result.content[0].text).toContain('Failed to mark email');
  });
});

// ──────────────────────────────────────────────────
// handleReadEmail
// ──────────────────────────────────────────────────
describe('handleReadEmail', () => {
  const mockEmail = {
    id: 'email-1',
    subject: 'Important Meeting',
    from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
    toRecipients: [
      { emailAddress: { name: 'Bob', address: 'bob@example.com' } },
    ],
    body: { contentType: 'text', content: 'Meeting at 3pm' },
    receivedDateTime: '2024-01-15T10:00:00Z',
    conversationId: 'conv-1',
    internetMessageId: '<msg123@example.com>',
  };

  it('should read an email', async () => {
    callGraphAPI.mockResolvedValue(mockEmail);

    const result = await handleReadEmail({ id: 'email-1' });

    expect(result.content[0].text).toBeDefined();
    expect(result._meta.emailId).toBe('email-1');
    expect(result._meta.conversationId).toBe('conv-1');
  });

  it('should handle email not found', async () => {
    callGraphAPI.mockResolvedValue(null);

    const result = await handleReadEmail({ id: 'bad-id' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
    expect(result.content[0].text).toContain('Next step:');
  });

  it('explains a Graph 404 without exposing the raw error JSON', async () => {
    callGraphAPI.mockRejectedValue(
      new Error(
        'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"The specified object was not found in the store."}}'
      )
    );

    const result = await handleReadEmail({ id: 'moved-id' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/may have been moved or deleted/i);
    expect(result.content[0].text).toContain('Next step:');
    expect(result.content[0].text).toContain('sharedMailbox');
    expect(result.content[0].text).not.toContain('ErrorItemNotFound');
    expect(result.content[0].text).not.toContain('API call failed');
  });

  it('classifies a structured Graph 404 even without a status string', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 })
    );

    const result = await handleReadEmail({ id: 'deleted-id' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/may have been moved or deleted/i);
    expect(result.content[0].text).toContain('Next step:');
  });

  it('explains a malformed Graph message ID without exposing the raw JSON', async () => {
    callGraphAPI.mockRejectedValue(
      new Error(
        'API call failed with status 400: {"error":{"code":"ErrorInvalidIdMalformed","message":"The Id is malformed."}}'
      )
    );

    const result = await handleReadEmail({ id: 'bad/id' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('message ID is invalid');
    expect(result.content[0].text).toContain('search-emails');
    expect(result.content[0].text).toContain('sharedMailbox');
    expect(result.content[0].text).not.toContain('ErrorInvalidIdMalformed');
    expect(result.content[0].text).not.toContain('API call failed');
  });

  it('recognizes a structured malformed-ID error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('Invalid ID'), {
        status: 400,
        graphCode: 'ErrorInvalidIdMalformed',
      })
    );
    const result = await handleReadEmail({ id: 'bad/id' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('message ID is invalid');
  });

  it.each([401, 403])(
    'classifies Graph %i without echoing its response body',
    async (status) => {
      callGraphAPI.mockRejectedValue(
        new Error(
          `API call failed with status ${status}: {"error":{"code":"Denied","message":"PRIVATE_GRAPH_ERROR_BODY"}}`
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Next step:');
      expect(result.content[0].text).not.toContain('PRIVATE_GRAPH_ERROR_BODY');
      expect(result.content[0].text).not.toContain('API call failed');
      if (status === 401) {
        expect(result.content[0].text).toContain('authenticate');
      } else {
        expect(result.content[0].text).toContain('refused this read');
        expect(result.content[0].text).toContain('action=about');
      }
    }
  );

  it('reads the 404 from the Graph error, not from other text in the message', async () => {
    callGraphAPI.mockRejectedValue(new Error('socket hang up near status 404'));

    const result = await handleReadEmail({ id: 'some-id' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Failed to read email');
    expect(result.content[0].text).not.toMatch(/moved or deleted/i);
  });

  it('should require email ID', async () => {
    const result = await handleReadEmail({});
    expect(result.content[0].text).toBe('Email ID is required.');
  });

  it('should handle invalid mailbox error', async () => {
    callGraphAPI.mockRejectedValue(
      new Error("doesn't belong to the targeted mailbox")
    );

    const result = await handleReadEmail({ id: 'bad-id' });
    expect(result.content[0].text).toContain('invalid');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleReadEmail({ id: 'email-1' });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(new Error('Fetch failed'));

    const result = await handleReadEmail({ id: 'email-1' });
    expect(result.content[0].text).toContain('Failed to read email');
  });

  // #408: every other Graph failure reports status and code only, never the
  // response body, and says what to do next.
  describe('other Graph failures (#408)', () => {
    const graphFailure = (status, code) => {
      const error = new Error(
        `API call failed with status ${status}: {"error":{"code":"${code}","message":"PRIVATE_GRAPH_ERROR_BODY from alice@example.com"}}`
      );
      error.status = status;
      error.graphCode = code;
      return error;
    };

    it.each([
      [503, 'ServiceUnavailable'],
      [429, 'TooManyRequests'],
      [500, 'InternalServerError'],
      [504, 'GatewayTimeout'],
    ])(
      'reports Graph %i %s by status and code, with a retry step',
      async (status, code) => {
        callGraphAPI.mockRejectedValue(graphFailure(status, code));

        const result = await handleReadEmail({ id: 'mail-1' });
        const text = result.content[0].text;

        expect(result.isError).toBe(true);
        expect(text).toContain(`Failed to read email (${status} ${code}).`);
        expect(text).toContain('Next step:');
        expect(text).toMatch(/retry/i);
        expect(text).not.toContain('PRIVATE_GRAPH_ERROR_BODY');
        expect(text).not.toContain('alice@example.com');
        expect(text).not.toContain('API call failed');
      }
    );

    it('a 429 asking for more than 60 s says how long to wait, not "a minute" (#419, N3)', async () => {
      callGraphAPI.mockRejectedValue(
        Object.assign(graphFailure(429, 'TooManyRequests'), { retryAfter: 120 })
      );

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        'Failed to read email (429 TooManyRequests).\n\nNext step: Microsoft Graph is throttling this account and asked to wait 120 seconds (about 2 minutes): wait at least that long, then retry. Retrying sooner is refused the same way.'
      );
    });

    it('reads status and code from a client message without the properties', async () => {
      callGraphAPI.mockRejectedValue(
        new Error(
          'API call failed with status 503: {"error":{"code":"ServiceUnavailable","message":"PRIVATE_GRAPH_ERROR_BODY"}}'
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.content[0].text).toContain(
        'Failed to read email (503 ServiceUnavailable).'
      );
      expect(result.content[0].text).not.toContain('PRIVATE_GRAPH_ERROR_BODY');
    });

    it('points a 400 other than a malformed ID at search-emails for a fresh ID', async () => {
      callGraphAPI.mockRejectedValue(graphFailure(400, 'ErrorInvalidRequest'));

      const result = await handleReadEmail({ id: 'mail-1' });
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toContain('Failed to read email (400 ErrorInvalidRequest).');
      expect(text).toContain('Next step:');
      expect(text).toContain('search-emails');
      expect(text).not.toContain('PRIVATE_GRAPH_ERROR_BODY');
    });

    it('reports a non-JSON Graph body by status alone', async () => {
      callGraphAPI.mockRejectedValue(
        Object.assign(
          new Error(
            'API call failed with status 502: <html>PRIVATE_PROXY_PAGE</html>'
          ),
          { status: 502 }
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.content[0].text).toContain(
        'Failed to read email (502 BadGateway).'
      );
      expect(result.content[0].text).not.toContain('PRIVATE_PROXY_PAGE');
    });

    it('reports a network error by its code, not its message', async () => {
      callGraphAPI.mockRejectedValue(
        Object.assign(
          new Error('Network error during API call: PRIVATE_SOCKET_DETAIL'),
          { code: 'ETIMEDOUT' }
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toContain('Failed to read email (ETIMEDOUT).');
      expect(text).toContain('Next step:');
      expect(text).not.toContain('PRIVATE_SOCKET_DETAIL');
    });

    it('never echoes the message of an error with no status or code', async () => {
      callGraphAPI.mockRejectedValue(new Error('PRIVATE_UNCLASSIFIED_DETAIL'));

      const result = await handleReadEmail({ id: 'mail-1' });
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toContain('Failed to read email.');
      expect(text).toContain('Next step:');
      expect(text).not.toContain('PRIVATE_UNCLASSIFIED_DETAIL');
    });

    it("shows the Graph client's own refusal, sent before any request", async () => {
      callGraphAPI.mockRejectedValue(
        new Error(
          'Invalid resource path: IDs must not contain "." or ".." path segments'
        )
      );

      const result = await handleReadEmail({ id: '..' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Invalid resource path');
      expect(result.content[0].text).toContain('search-emails');
    });

    it('copes with a thrown value that is not an Error', async () => {
      callGraphAPI.mockRejectedValue('PRIVATE_STRING_THROWN');

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to read email.');
      expect(result.content[0].text).not.toContain('PRIVATE_STRING_THROWN');
    });

    it('gives the foreign-mailbox ID refusal a next step', async () => {
      callGraphAPI.mockRejectedValue(
        new Error(
          'API call failed with status 400: {"error":{"code":"ErrorInvalidMailboxItemId","message":"Item Id doesn\'t belong to the targeted mailbox."}}'
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Next step:');
      expect(result.content[0].text).toContain('sharedMailbox');
      expect(result.content[0].text).not.toContain('API call failed');
    });

    it('does not echo the message of a failure outside the Graph call', async () => {
      ensureAuthenticated.mockRejectedValue(
        Object.assign(
          new Error(
            "EACCES: permission denied, open '/home/PRIVATE_USER/.outlook-assistant-tokens.json'"
          ),
          { code: 'EACCES' }
        )
      );

      const result = await handleReadEmail({ id: 'mail-1' });
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toContain('Failed to read email (EACCES).');
      expect(text).toContain('Next step:');
      expect(text).not.toContain('PRIVATE_USER');
      expect(text).not.toContain('Error accessing email');
    });

    it('keeps the detail in the debug log, redacted', async () => {
      const previous = process.env.OUTLOOK_DEBUG;
      process.env.OUTLOOK_DEBUG = 'true';
      try {
        callGraphAPI.mockRejectedValue(graphFailure(503, 'ServiceUnavailable'));

        await handleReadEmail({ id: 'mail-1' });

        const logged = console.error.mock.calls.map((c) => c.join(' ')).join();
        expect(logged).toContain('503');
        expect(logged).toContain('PRIVATE_GRAPH_ERROR_BODY');
        expect(logged).not.toContain('alice@example.com');
      } finally {
        if (previous === undefined) delete process.env.OUTLOOK_DEBUG;
        else process.env.OUTLOOK_DEBUG = previous;
      }
    });
  });
});

// ──────────────────────────────────────────────────
// handleListAttachments
// ──────────────────────────────────────────────────
describe('handleListAttachments', () => {
  it('should list attachments', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        {
          id: 'att-1',
          name: 'report.pdf',
          contentType: 'application/pdf',
          size: 51200,
          isInline: false,
        },
        {
          id: 'att-2',
          name: 'logo.png',
          contentType: 'image/png',
          size: 10240,
          isInline: true,
        },
      ],
    });

    const result = await handleListAttachments({ messageId: 'msg-1' });

    expect(result.content[0].text).toContain('Found 2 attachments:');
    expect(result.content[0].text).toContain('report.pdf');
    expect(result.content[0].text).toContain('[inline]');
  });

  it('should handle no attachments', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleListAttachments({ messageId: 'msg-1' });
    expect(result.content[0].text).toContain('No attachments found');
  });

  it('should require messageId', async () => {
    const result = await handleListAttachments({});
    expect(result.content[0].text).toContain('messageId is required');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListAttachments({ messageId: 'msg-1' });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
        ),
        { status: 404, graphCode: 'ErrorItemNotFound' }
      )
    );

    const result = await handleListAttachments({ messageId: 'msg-1' });
    const text = result.content[0].text;
    expect(text).toMatch(
      /^Error listing attachments \(404 ErrorItemNotFound\)\./
    );
    expect(text).toContain('Next step: Take current IDs');
    expect(text).not.toContain('secret body text');
  });
});

// ──────────────────────────────────────────────────
// handleGetAttachmentContent
// ──────────────────────────────────────────────────
describe('handleGetAttachmentContent', () => {
  it('should return text file content', async () => {
    const base64Content = Buffer.from('Hello text file').toString('base64');
    callGraphAPI.mockResolvedValue({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'readme.txt',
      contentType: 'text/plain',
      size: 15,
      contentBytes: base64Content,
    });

    const result = await handleGetAttachmentContent({
      messageId: 'msg-1',
      attachmentId: 'att-1',
    });

    expect(result.content[0].text).toContain('readme.txt');
    expect(result.content[0].text).toContain('Hello text file');
  });

  it('should return binary file metadata', async () => {
    callGraphAPI.mockResolvedValue({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'photo.jpg',
      contentType: 'image/jpeg',
      size: 102400,
      contentBytes: 'base64data',
    });

    const result = await handleGetAttachmentContent({
      messageId: 'msg-1',
      attachmentId: 'att-1',
    });

    expect(result.content[0].text).toContain('photo.jpg');
    expect(result.content[0].text).toContain('action=`download`');
  });

  it('should require both IDs', async () => {
    const result = await handleGetAttachmentContent({ messageId: 'msg-1' });
    expect(result.content[0].text).toContain('required');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetAttachmentContent({
      messageId: 'msg-1',
      attachmentId: 'att-1',
    });
    expect(result.content[0].text).toContain('Authentication required');
  });
});

// ──────────────────────────────────────────────────
// handleGetEmailHeaders
// ──────────────────────────────────────────────────
describe('handleGetEmailHeaders', () => {
  const mockEmailWithHeaders = {
    id: 'email-1',
    subject: 'Test Email',
    from: { emailAddress: { address: 'sender@example.com' } },
    receivedDateTime: '2024-01-15T10:00:00Z',
    internetMessageId: '<msg123@example.com>',
    conversationId: 'conv-1',
    internetMessageHeaders: [
      { name: 'Message-ID', value: '<msg123@example.com>' },
      { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
      { name: 'X-Mailer', value: 'Outlook 16.0' },
      {
        name: 'Authentication-Results',
        value: 'spf=pass dkim=pass dmarc=pass',
      },
    ],
  };

  it('should return email headers', async () => {
    callGraphAPI.mockResolvedValue(mockEmailWithHeaders);

    const result = await handleGetEmailHeaders({ id: 'email-1' });

    expect(result.content[0].text).toContain('Email Headers');
    expect(result.content[0].text).toContain('sender@example.com');
    expect(result._meta.headerCount).toBe(4);
  });

  it('should return raw JSON format', async () => {
    callGraphAPI.mockResolvedValue(mockEmailWithHeaders);

    const result = await handleGetEmailHeaders({ id: 'email-1', raw: true });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.headers).toHaveLength(4);
    expect(result._meta.format).toBe('json');
  });

  it('should filter important headers only', async () => {
    callGraphAPI.mockResolvedValue(mockEmailWithHeaders);

    const result = await handleGetEmailHeaders({
      id: 'email-1',
      importantOnly: true,
    });

    expect(result._meta.displayedHeaders).toBeLessThanOrEqual(
      result._meta.headerCount
    );
  });

  it('should require email ID', async () => {
    const result = await handleGetEmailHeaders({});
    expect(result.content[0].text).toBe('Email ID is required.');
  });

  it('should handle email not found', async () => {
    callGraphAPI.mockResolvedValue(null);

    const result = await handleGetEmailHeaders({ id: 'bad-id' });
    expect(result.content[0].text).toContain('not found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetEmailHeaders({ id: 'email-1' });
    expect(result.content[0].text).toContain('Authentication required');
  });
});

// ──────────────────────────────────────────────────
// handleListEmailsDelta
// ──────────────────────────────────────────────────
describe('handleListEmailsDelta', () => {
  it('should perform initial sync', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        {
          id: 'msg-1',
          subject: 'New email',
          receivedDateTime: '2024-01-15T10:00:00Z',
        },
        {
          id: 'msg-2',
          subject: 'Another email',
          receivedDateTime: '2024-01-14T09:00:00Z',
        },
      ],
      '@odata.deltaLink':
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=abc',
    });

    const result = await handleListEmailsDelta({});

    expect(result.content[0].text).toContain('Delta Sync');
    expect(result.content[0].text).toContain('Initial');
    expect(result._meta.syncType).toBe('initial');
    expect(result._meta.itemCount).toBe(2);
    expect(result._meta.deltaToken).toBe(
      'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=abc'
    );
  });

  it('should perform incremental sync with delta token', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        { id: 'msg-3', subject: 'Updated', receivedDateTime: '2024-01-16' },
        { id: 'msg-4', '@removed': { reason: 'deleted' } },
      ],
      '@odata.deltaLink':
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=def',
    });

    const result = await handleListEmailsDelta({
      deltaToken:
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=abc',
    });

    expect(result._meta.syncType).toBe('incremental');
    expect(result._meta.changesSummary.updated).toBe(1);
    expect(result._meta.changesSummary.deleted).toBe(1);
  });

  it('labels removals honestly and says what updated counts (#376)', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        { id: 'msg-3', subject: 'New', receivedDateTime: '2024-01-16' },
        { id: 'msg-4', '@removed': { reason: 'deleted' } },
      ],
      '@odata.deltaLink':
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=def',
    });

    const result = await handleListEmailsDelta({
      deltaToken:
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=abc',
    });
    const text = result.content[0].text;

    // A message moved to another folder also comes back as @removed.
    expect(text).not.toMatch(/Deleted Items|\| Deleted \|/);
    expect(text).toContain(
      '### Removed from this folder (moved or deleted): 1'
    );
    expect(text).toContain('| Removed (moved or deleted) | 1 |');
    expect(text).toMatch(
      /New and changed messages both count as Created\/Updated \(`_meta\.changesSummary\.updated`\)/
    );
  });

  it('documents the changesSummary counts in the deltaMode description (#376)', () => {
    const { TOOLS } = require('../../tools');
    const tool = TOOLS.find((t) => t.name === 'search-emails');
    const desc = tool.inputSchema.properties.deltaMode.description;
    expect(desc).toMatch(/`updated` counts new and changed messages/);
    expect(desc).toMatch(
      /`deleted` counts messages moved out of the folder or deleted/
    );
  });

  it('should handle minimal verbosity', async () => {
    callGraphAPI.mockResolvedValue({
      value: [{ id: 'msg-1', subject: 'Test' }],
      '@odata.deltaLink': 'token',
    });

    const result = await handleListEmailsDelta({
      outputVerbosity: 'minimal',
    });

    expect(result.content[0].text).toContain('Items');
    expect(result.content[0].text).toContain('Delta Token');
  });

  it('should handle expired delta token', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 410: {"error":{"code":"SyncStateNotFound","message":"secret body text"}}'
        ),
        { status: 410, graphCode: 'SyncStateNotFound' }
      )
    );

    const result = await handleListEmailsDelta({
      deltaToken:
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=expired',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Delta Token Expired');
    expect(result.content[0].text).toContain(
      'Next step: Start a new initial sync'
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  it('reads an expired token from the status, not from "410" in other text', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"message":"410 rows"}}'
        ),
        { status: 500 }
      )
    );

    const result = await handleListEmailsDelta({
      deltaToken:
        'https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=some',
    });

    expect(result.content[0].text).not.toContain('Delta Token Expired');
    expect(result.content[0].text).toMatch(
      /^Delta sync failed \(500 InternalServerError\)\./
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListEmailsDelta({});
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleListEmailsDelta({});
    expect(result.content[0].text).toMatch(
      /^Delta sync failed \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  // #254: `$top` on messages/delta caps the whole sync, not the page; the
  // page size goes in the Prefer header on every request instead.
  describe('page size (#254)', () => {
    const TOKEN =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc';

    // The initial sync resolves the folder first, so pick out the delta call.
    const deltaCall = () =>
      callGraphAPI.mock.calls.find(
        ([, , path]) => path.endsWith('/messages/delta') || path === TOKEN
      );

    beforeEach(() => {
      callGraphAPI.mockResolvedValue({
        id: 'inbox-id',
        value: [],
        '@odata.deltaLink': TOKEN,
      });
    });

    it('sends the page size as Prefer, never $top, on the initial sync', async () => {
      await handleListEmailsDelta({ deltaMode: true, maxResults: 5 });

      const call = deltaCall();
      expect(call[4].$top).toBeUndefined();
      expect(call[4].$select).toBeDefined();
      expect(call[5]).toEqual({ Prefer: 'odata.maxpagesize=5' });
    });

    it('sends Prefer with no query params when following a token', async () => {
      await handleListEmailsDelta({ deltaToken: TOKEN, maxResults: 5 });

      const call = deltaCall();
      expect(call[4]).toEqual({});
      expect(call[5]).toEqual({ Prefer: 'odata.maxpagesize=5' });
    });

    it('defaults the page size to 100 when following a token', async () => {
      await handleListEmailsDelta({ deltaToken: TOKEN });

      expect(deltaCall()[5]).toEqual({ Prefer: 'odata.maxpagesize=100' });
    });

    it.each([
      [undefined, 100],
      ['abc', 100],
      [NaN, 100],
      [0, 1],
      [-3, 1],
      [1, 1],
      [7.9, 7],
      [200, 200],
      [201, 200],
      [5000, 200],
    ])('clamps maxResults %p to a page size of %p', async (input, expected) => {
      await handleListEmailsDelta({ deltaMode: true, maxResults: input });

      expect(deltaCall()[5]).toEqual({
        Prefer: `odata.maxpagesize=${expected}`,
      });
    });

    it('labels a nextLink page as a continuation with more changes', async () => {
      const nextLink =
        'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=xyz';
      callGraphAPI.mockResolvedValue({
        id: 'inbox-id',
        value: [{ id: 'msg-1', subject: 'One' }],
        '@odata.nextLink': nextLink,
      });

      const result = await handleListEmailsDelta({
        deltaMode: true,
        maxResults: 1,
      });

      expect(result._meta.tokenType).toBe('continuation');
      expect(result._meta.hasMoreChanges).toBe(true);
      expect(result._meta.deltaToken).toBe(nextLink);
      expect(result.content[0].text).toContain(
        'pass the same `maxResults` on every page'
      );
    });
  });
});

// ──────────────────────────────────────────────────
// handleGetMimeContent
// ──────────────────────────────────────────────────
describe('handleGetMimeContent', () => {
  const mockMimeContent =
    'From: sender@example.com\r\n' +
    'To: recipient@example.com\r\n' +
    'Subject: Test Email\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    'Message-ID: <msg123@example.com>\r\n' +
    '\r\n' +
    'This is the email body.\r\n';

  it('should return full MIME content', async () => {
    callGraphAPIRaw.mockResolvedValue(Buffer.from(mockMimeContent));

    const result = await handleGetMimeContent({ id: 'email-1' });

    expect(result.content[0].text).toContain('MIME Content');
    expect(result.content[0].text).toContain('sender@example.com');
    expect(result.content[0].text).toContain('Test Email');
    expect(result._meta.emailId).toBe('email-1');
    expect(result._meta.format).toBe('raw');
  });

  it('should return headers only', async () => {
    callGraphAPIRaw.mockResolvedValue(Buffer.from(mockMimeContent));

    const result = await handleGetMimeContent({
      id: 'email-1',
      headersOnly: true,
    });

    expect(result.content[0].text).toContain('Headers Only');
    expect(result._meta.headersOnly).toBe(true);
  });

  it('should return base64 encoded content', async () => {
    callGraphAPIRaw.mockResolvedValue(Buffer.from(mockMimeContent));

    const result = await handleGetMimeContent({
      id: 'email-1',
      base64: true,
    });

    expect(result.content[0].text).toContain('Base64 Encoded');
    expect(result._meta.format).toBe('base64');
  });

  it('should handle content exceeding size limit', async () => {
    const largeMime = `Subject: Big\r\nContent-Type: text/plain\r\n\r\n${'x'.repeat(2000000)}`;
    callGraphAPIRaw.mockResolvedValue(Buffer.from(largeMime));

    const result = await handleGetMimeContent({
      id: 'email-1',
      maxSize: 1024 * 1024,
    });

    expect(result.content[0].text).toContain('Too Large');
    expect(result._meta.truncated).toBe(true);
  });

  it('should require email ID', async () => {
    const result = await handleGetMimeContent({});
    expect(result.content[0].text).toMatch(
      /^Email ID is required\.\n\nNext step: .*search-emails/
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetMimeContent({ id: 'email-1' });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPIRaw.mockRejectedValue(new Error('MIME fetch failed'));

    const result = await handleGetMimeContent({ id: 'email-1' });
    expect(result.content[0].text).toContain('Failed to get MIME content');
  });
});

// ──────────────────────────────────────────────────
// handleSearchByMessageId
// ──────────────────────────────────────────────────
describe('handleSearchByMessageId', () => {
  it('should find email by Message-ID', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        {
          id: 'email-1',
          subject: 'Found Email',
          from: { emailAddress: { address: 'sender@example.com' } },
        },
      ],
    });

    const result = await handleSearchByMessageId({
      messageId: '<msg123@example.com>',
    });

    expect(result.content[0].text).toContain('Message-ID Search Results');
    expect(result.content[0].text).toContain('1 email(s)');
    expect(result._meta.matchCount).toBe(1);
  });

  it('should handle no results', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleSearchByMessageId({
      messageId: '<nonexistent@example.com>',
    });

    expect(result.content[0].text).toContain('No Email Found');
  });

  it('should require messageId', async () => {
    const result = await handleSearchByMessageId({});
    expect(result.content[0].text).toContain('Message-ID is required');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSearchByMessageId({
      messageId: '<msg@example.com>',
    });
    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleSearchByMessageId({
      messageId: '<msg@example.com>',
    });
    expect(result.content[0].text).toMatch(
      /^Error searching by Message-ID \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

// #262: pages after the first of an initial sync were labelled incremental
// and their items counted as Created/Updated.
describe('handleListEmailsDelta sync phase across pages (#262)', () => {
  const page = (n, next) => ({
    value: [{ id: `m${n}`, subject: `S${n}`, receivedDateTime: '2026-10-05' }],
    ...next,
  });
  const skip = (n) =>
    `https://graph.microsoft.com/v1.0/me/mailFolders('f')/messages/delta?$skiptoken=page${n}`;
  const delta =
    "https://graph.microsoft.com/v1.0/me/mailFolders('f')/messages/delta?$deltatoken=done";
  // Delta pages come off this queue; any other call (folder lookup) gets a
  // folder.
  let pages;
  beforeEach(() => {
    pages = [];
    callGraphAPI.mockImplementation((_t, _m, path) =>
      Promise.resolve(/delta/.test(path) ? pages.shift() : { id: 'f' })
    );
  });

  it('labels every page of an initial sync as initial', async () => {
    pages.push(page(1, { '@odata.nextLink': skip(2) }));
    const first = await handleListEmailsDelta({ maxResults: 1 });
    expect(first._meta.syncType).toBe('initial');

    pages.push(page(2, { '@odata.deltaLink': delta }));
    const last = await handleListEmailsDelta({
      deltaToken: skip(2),
      maxResults: 1,
    });
    expect(last._meta.syncType).toBe('initial');
    expect(last._meta.changesSummary).toMatchObject({ created: 1, updated: 0 });
    expect(last.content[0].text).toContain('Delta Sync (Initial)');
    expect(last.content[0].text).not.toMatch(/Emails in standard/);
  });

  it('labels the continuation of an incremental sync as incremental', async () => {
    pages.push(page(3, { '@odata.nextLink': skip(4) }));
    const first = await handleListEmailsDelta({ deltaToken: delta });
    expect(first._meta.syncType).toBe('incremental');

    pages.push(page(4, { '@odata.deltaLink': delta }));
    const next = await handleListEmailsDelta({ deltaToken: skip(4) });
    expect(next._meta.syncType).toBe('incremental');
    expect(next._meta.changesSummary.updated).toBe(1);
  });

  // The phase memory holds 200 tokens; using one keeps it (#439).
  it('forgets the continuation tokens unused for longest, not the oldest', async () => {
    const issue = async (n) => {
      pages.push(page(n, { '@odata.nextLink': skip(n) }));
      const started = await handleListEmailsDelta({ maxResults: 1 });
      expect(started._meta.syncType).toBe('initial');
    };
    const phaseOf = async (n) => {
      pages.push(page(n, { '@odata.deltaLink': delta }));
      const result = await handleListEmailsDelta({ deltaToken: skip(n) });
      return result._meta.syncType;
    };

    await issue(1000);
    await issue(1001);
    for (let n = 1002; n < 1200; n++) await issue(n); // 200 held
    expect(await phaseOf(1000)).toBe('initial'); // used: now the newest
    await issue(1200); // one too many: 1001 goes

    expect(await phaseOf(1000)).toBe('initial');
    expect(await phaseOf(1001)).toBe('unknown');
    expect(await phaseOf(1002)).toBe('initial');
  });

  it('says so when a continuation token was not issued by this server', async () => {
    pages.push(page(5, { '@odata.deltaLink': delta }));
    const result = await handleListEmailsDelta({ deltaToken: skip(99) });
    expect(result._meta.syncType).toBe('unknown');
    expect(result.content[0].text).toMatch(/initial or incremental unknown/);
  });
});

// #322: minimal verbosity listed only counts and a token, so callers could not
// act on what changed.
describe('handleListEmailsDelta minimal verbosity lists the changes (#322)', () => {
  const DELTA =
    "https://graph.microsoft.com/v1.0/me/mailFolders('f')/messages/delta?$deltatoken=next";

  it('lists each changed item with ID, subject and sender, and removed IDs', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        {
          id: 'AAMkChanged1',
          subject: 'Quarterly report',
          from: { emailAddress: { name: 'Ann', address: 'ann@example.com' } },
        },
        { id: 'AAMkChanged2', subject: '', from: null },
        { id: 'AAMkGone1', '@removed': { reason: 'deleted' } },
        { id: 'AAMkGone2', '@removed': { reason: 'changed' } },
      ],
      '@odata.deltaLink': DELTA,
    });

    const result = await handleListEmailsDelta({
      deltaToken: DELTA,
      outputVerbosity: 'minimal',
    });
    const text = result.content[0].text;

    expect(text).toContain(
      '1. AAMkChanged1 | Quarterly report | ann@example.com'
    );
    expect(text).toContain('2. AAMkChanged2 | (no subject) | unknown');
    expect(text).toContain(
      '**Removed from this folder (moved or deleted)** (2)'
    );
    expect(text).toContain('`AAMkGone1`');
    expect(text).toContain('`AAMkGone2`');
    // Removed items are not listed as changed.
    expect(text).not.toMatch(/\d\. AAMkGone1/);
    // Still compact: no standard-verbosity blocks.
    expect(text).not.toContain('### Emails');
    expect(text).not.toContain('From:');
  });

  it('lists the items of an initial sync page too', async () => {
    callGraphAPI.mockImplementation((_t, _m, path) =>
      Promise.resolve(
        /delta/.test(path)
          ? {
              value: [
                {
                  id: 'AAMkFirst',
                  subject: 'Hello',
                  from: { emailAddress: { address: 'bo@example.com' } },
                },
              ],
              '@odata.deltaLink': DELTA,
            }
          : { id: 'f' }
      )
    );

    const result = await handleListEmailsDelta({ outputVerbosity: 'minimal' });
    const text = result.content[0].text;

    expect(text).toContain('1. AAMkFirst | Hello | bo@example.com');
    expect(text).not.toMatch(/Removed \(/);
  });

  // Live (2026-10-08): an incremental update carries only the changed
  // properties, e.g. { id, parentFolderId, isRead }, not subject or from.
  it('names the changed fields when Graph returns no subject or sender', async () => {
    callGraphAPI.mockResolvedValue({
      value: [
        {
          '@odata.type': '#microsoft.graph.message',
          id: 'AAMkPartial',
          parentFolderId: 'inbox-id',
          isRead: false,
        },
      ],
      '@odata.deltaLink': DELTA,
    });

    for (const outputVerbosity of ['minimal', 'standard']) {
      const result = await handleListEmailsDelta({
        deltaToken: DELTA,
        outputVerbosity,
      });
      const text = result.content[0].text;
      expect(text).toContain('AAMkPartial');
      expect(text).not.toContain('(no subject)');
      expect(text).not.toMatch(/unknown/i);
      expect(text).toMatch(/only the changed properties/);
      if (outputVerbosity === 'minimal') {
        expect(text).toContain('1. AAMkPartial | changed: isRead');
      }
    }
  });

  it('says plainly when the page has no changes', async () => {
    callGraphAPI.mockResolvedValue({ value: [], '@odata.deltaLink': DELTA });

    const result = await handleListEmailsDelta({
      deltaToken: DELTA,
      outputVerbosity: 'minimal',
    });

    expect(result.content[0].text).toMatch(/No changes on this page/);
  });
});
