const { ownError } = require('../../utils/graph-failure');
const handleListEmails = require('../../email/list');
const { authRequiredError } = require('../../utils/tool-error');
const { callGraphAPIPaginated } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolderPath } = require('../../email/folder-utils');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../email/folder-utils');

// Define WELL_KNOWN_FOLDERS locally since the module is mocked
const WELL_KNOWN_FOLDERS = {
  inbox: 'me/mailFolders/inbox/messages',
  drafts: 'me/mailFolders/drafts/messages',
  sent: 'me/mailFolders/sentItems/messages',
  archive: 'me/mailFolders/archive/messages',
};

describe('handleListEmails', () => {
  const mockAccessToken = 'dummy_access_token';
  const mockEmails = [
    {
      id: 'email-1',
      subject: 'Test Email 1',
      from: {
        emailAddress: {
          name: 'John Doe',
          address: 'john@example.com',
        },
      },
      receivedDateTime: '2024-01-15T10:30:00Z',
      isRead: false,
    },
    {
      id: 'email-2',
      subject: 'Test Email 2',
      from: {
        emailAddress: {
          name: 'Jane Smith',
          address: 'jane@example.com',
        },
      },
      receivedDateTime: '2024-01-14T15:20:00Z',
      isRead: true,
    },
  ];

  beforeEach(() => {
    callGraphAPIPaginated.mockClear();
    ensureAuthenticated.mockClear();
    resolveFolderPath.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    console.error.mockRestore();
  });

  describe('successful email retrieval', () => {
    test('should list emails from inbox by default', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: mockEmails });

      const result = await handleListEmails({});

      expect(ensureAuthenticated).toHaveBeenCalledTimes(1);
      expect(resolveFolderPath).toHaveBeenCalledWith(
        mockAccessToken,
        'inbox',
        null
      );
      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        WELL_KNOWN_FOLDERS.inbox,
        expect.objectContaining({
          $top: expect.any(Number),
          $orderby: 'receivedDateTime desc',
        }),
        expect.any(Number), // requestedCount
        { messageIds: new Set() }
      );
      expect(result.content[0].text).toContain('## Emails in inbox (2)');
      expect(result.content[0].text).toContain('Test Email 1');
      expect(result.content[0].text).toContain('[UNREAD]');
    });

    test('should list emails from specified folder', async () => {
      const customFolder = 'drafts';
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.drafts);
      callGraphAPIPaginated.mockResolvedValue({ value: mockEmails });

      const result = await handleListEmails({ folder: customFolder });

      expect(resolveFolderPath).toHaveBeenCalledWith(
        mockAccessToken,
        customFolder,
        null
      );
      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        WELL_KNOWN_FOLDERS.drafts,
        expect.any(Object),
        expect.any(Number),
        { messageIds: new Set() }
      );
      expect(result.content[0].text).toContain(
        '## Emails in Drafts (system folder) (2)'
      );
    });

    test('should respect custom count parameter', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: [mockEmails[0]] });

      await handleListEmails({ count: 5 });

      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        WELL_KNOWN_FOLDERS.inbox,
        expect.objectContaining({
          $top: 5,
        }),
        5, // requestedCount
        { messageIds: new Set() }
      );
    });

    test('honours maxResults as alias for count in list mode (F-17 fix)', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: [mockEmails[0]] });

      await handleListEmails({ maxResults: 5 });

      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        WELL_KNOWN_FOLDERS.inbox,
        expect.objectContaining({ $top: 5 }),
        5,
        { messageIds: new Set() }
      );
    });

    test('count wins when both count and maxResults are provided', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: [mockEmails[0]] });

      await handleListEmails({ count: 7, maxResults: 99 });

      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        WELL_KNOWN_FOLDERS.inbox,
        expect.objectContaining({ $top: 7 }),
        7,
        { messageIds: new Set() }
      );
    });

    test('should format email list correctly with sender info', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: mockEmails });

      const result = await handleListEmails({});

      expect(result.content[0].text).toContain('John Doe <john@example.com>');
      expect(result.content[0].text).toContain('Jane Smith <jane@example.com>');
      expect(result.content[0].text).toContain('**Test Email 1**');
      expect(result.content[0].text).toContain('ID: `email-1`');
    });

    test('should handle email without sender info', async () => {
      const emailWithoutSender = {
        id: 'email-3',
        subject: 'No Sender Email',
        receivedDateTime: '2024-01-13T12:00:00Z',
        isRead: true,
      };

      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: [emailWithoutSender] });

      const result = await handleListEmails({});

      expect(result.content[0].text).toContain('No Sender Email');
      expect(result.content[0].text).not.toMatch(/From:|unknown/i);
    });
  });

  describe('empty results', () => {
    test('should return appropriate message when no emails found', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: [] });

      const result = await handleListEmails({});

      expect(result.content[0].text).toBe('No emails found in inbox.');
    });

    test('should return appropriate message when folder has no emails', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.archive);
      callGraphAPIPaginated.mockResolvedValue({ value: [] });

      const result = await handleListEmails({ folder: 'archive' });

      expect(result.content[0].text).toBe(
        'No emails found in Archive (system folder).'
      );
    });
  });

  describe('error handling', () => {
    test('should handle authentication error', async () => {
      ensureAuthenticated.mockRejectedValue(
        new Error('Authentication required')
      );

      const result = await handleListEmails({});

      expect(result.content[0].text).toBe(authRequiredError().content[0].text);
      expect(callGraphAPIPaginated).not.toHaveBeenCalled();
    });

    test('should handle Graph API error', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockRejectedValue(
        Object.assign(
          new Error(
            'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
          ),
          { status: 500, graphCode: 'InternalServerError' }
        )
      );

      const result = await handleListEmails({});

      // Status and code only, never the Graph body (#408).
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(
        /^Error listing emails \(500 InternalServerError\)\.\n\nNext step: /
      );
      expect(result.content[0].text).not.toContain('secret body text');
    });

    test('should handle folder resolution error', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockRejectedValue(
        ownError('Folder "InvalidFolder" not found.')
      );

      const result = await handleListEmails({ folder: 'InvalidFolder' });

      // The resolver's own text is shown (#408).
      expect(result.content[0].text).toMatch(
        /^Error listing emails: Folder "InvalidFolder" not found\./
      );
    });
  });

  describe('inbox endpoint verification', () => {
    test('should use me/mailFolders/inbox/messages for inbox folder', async () => {
      ensureAuthenticated.mockResolvedValue(mockAccessToken);
      resolveFolderPath.mockResolvedValue(WELL_KNOWN_FOLDERS.inbox);
      callGraphAPIPaginated.mockResolvedValue({ value: mockEmails });

      await handleListEmails({ folder: 'inbox' });

      expect(resolveFolderPath).toHaveBeenCalledWith(
        mockAccessToken,
        'inbox',
        null
      );
      expect(callGraphAPIPaginated).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        'me/mailFolders/inbox/messages',
        expect.any(Object),
        expect.any(Number),
        { messageIds: new Set() }
      );
    });
  });
});
