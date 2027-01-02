const {
  handleListFolders,
  handleCreateFolder,
  handleMoveEmails,
  handleGetFolderStats,
  handleDeleteFolder,
  folderTools,
} = require('../../folder');
const { ownError } = require('../../utils/graph-failure');
const { callGraphAPI, callGraphAPIBatch } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolder, listChildFolders } = require('../../folder/resolve');

const { batchThrough } = require('../helpers/graph-batch');
const { answerWellKnown } = require('../helpers/well-known-folders');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
// The shared resolver is unit-tested in resolve.test.js; here we mock it so
// handler tests exercise handler logic, not Graph traversal. (#216)
jest.mock('../../folder/resolve', () => ({
  ...jest.requireActual('../../folder/resolve'),
  resolveFolder: jest.fn(),
  listChildFolders: jest.fn(),
  shortcutClashes: () => Promise.resolve(new Map()),
}));

const mockAccessToken = 'test_token';

const mockFolders = [
  {
    id: 'folder-1',
    displayName: 'Inbox',
    parentFolderId: 'root',
    childFolderCount: 0,
    totalItemCount: 42,
    unreadItemCount: 5,
  },
  {
    id: 'folder-2',
    displayName: 'Sent Items',
    parentFolderId: 'root',
    childFolderCount: 0,
    totalItemCount: 100,
    unreadItemCount: 0,
  },
];

beforeEach(() => {
  jest.resetAllMocks();
  callGraphAPIBatch.mockImplementation(batchThrough(callGraphAPI));
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('handleListFolders', () => {
  it('should list folders as flat list with IDs', async () => {
    listChildFolders.mockResolvedValue(mockFolders);

    const result = await handleListFolders({});

    expect(result.content[0].text).toContain('Found 2 folders');
    listChildFolders.mockResolvedValue([mockFolders[0]]);
    expect((await handleListFolders({})).content[0].text).toContain(
      'Found 1 folder:'
    );
    listChildFolders.mockResolvedValue(mockFolders);
    expect(result.content[0].text).toContain('Inbox');
    expect(result.content[0].text).toContain('Sent Items');
    // #216: folder IDs surfaced so callers can address folders directly.
    expect(result.content[0].text).toContain('[id: folder-1]');
  });

  it('should include item counts when requested', async () => {
    listChildFolders.mockResolvedValue(mockFolders);

    const result = await handleListFolders({ includeItemCounts: true });

    expect(result.content[0].text).toContain('42 items');
    expect(result.content[0].text).toContain('5 unread');
  });

  it('should format as hierarchy when requested', async () => {
    listChildFolders.mockResolvedValue(mockFolders);

    const result = await handleListFolders({ includeChildren: true });

    expect(result.content[0].text).toContain('Folder Hierarchy');
  });

  it('should show a nested folder with its full path', async () => {
    listChildFolders
      // top-level
      .mockResolvedValueOnce([
        {
          id: 'triage',
          displayName: 'Triage',
          parentFolderId: 'root',
          childFolderCount: 1,
        },
      ])
      // children of Triage
      .mockResolvedValueOnce([
        {
          id: 'del',
          displayName: 'Delete',
          parentFolderId: 'triage',
          childFolderCount: 0,
        },
      ]);

    const result = await handleListFolders({});

    expect(result.content[0].text).toContain('Triage/Delete');
    expect(result.content[0].text).toContain('[id: del]');
  });

  it('should flag the listing partial when a child fetch fails', async () => {
    listChildFolders
      .mockResolvedValueOnce([
        {
          id: 'secret',
          displayName: 'Secret',
          parentFolderId: 'root',
          childFolderCount: 2,
        },
      ])
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'API call failed with status 403: {"error":{"code":"ErrorAccessDenied","message":"secret body text"}}'
          ),
          { status: 403, graphCode: 'ErrorAccessDenied' }
        )
      );

    const result = await handleListFolders({});

    expect(result._meta.partial).toBe(true);
    expect(result._meta.warnings[0]).toContain('Secret');
    // Status and code only, never the Graph body (#408).
    expect(result._meta.warnings[0]).toContain('403 ErrorAccessDenied');
    expect(JSON.stringify(result)).not.toContain('secret body text');
    expect(result.content[0].text).toContain('Partial listing');
  });

  it('should flag the listing partial when the depth cap is hit', async () => {
    // Every level reports one child, so the walk runs into the depth-20 cap.
    listChildFolders.mockImplementation((_token, parentId) =>
      Promise.resolve([
        {
          id: `f-${parentId || 'root'}`,
          displayName: `L${parentId || 'root'}`,
          parentFolderId: parentId || 'root',
          childFolderCount: 1,
        },
      ])
    );

    const result = await handleListFolders({});

    expect(result._meta.partial).toBe(true);
    expect(result._meta.warnings.join('\n')).toContain('Depth limit (20)');
  });

  it('should handle empty folders', async () => {
    listChildFolders.mockResolvedValue([]);

    const result = await handleListFolders({});

    expect(result.content[0].text).toContain('No folders found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListFolders({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    listChildFolders.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleListFolders({});

    expect(result.content[0].text).toMatch(
      /^Error listing folders \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleCreateFolder', () => {
  it('should create a folder at root level', async () => {
    listChildFolders.mockResolvedValue([]); // no siblings → no duplicate
    callGraphAPI.mockResolvedValue({ id: 'new-folder-id' });

    const result = await handleCreateFolder({ name: 'My Folder' });

    expect(result.content[0].text).toContain('Successfully created folder');
    expect(result.content[0].text).toContain('My Folder');
    expect(result.content[0].text).toContain('root level');
  });

  it('should include the new folder ID in response (F-31)', async () => {
    listChildFolders.mockResolvedValue([]);
    callGraphAPI.mockResolvedValue({ id: 'new-folder-id-12345' });

    const result = await handleCreateFolder({ name: 'WithId' });

    expect(result.content[0].text).toMatch(/\*\*ID\*\*: new-folder-id-12345/);
    expect(result._meta.folderId).toBe('new-folder-id-12345');
  });

  it('should create a folder inside a parent path', async () => {
    resolveFolder.mockResolvedValue({
      id: 'parent-id',
      displayName: 'Acme',
      path: 'Clients/Acme',
      parentId: 'clients-id',
    });
    listChildFolders.mockResolvedValue([]);
    callGraphAPI.mockResolvedValue({ id: 'new-folder-id' });

    const result = await handleCreateFolder({
      name: 'Subfolder',
      parentFolder: 'Clients/Acme',
    });

    expect(result.content[0].text).toContain('Successfully created folder');
    expect(result.content[0].text).toContain('inside "Clients/Acme"');
  });

  it('should not create if a sibling with the same name exists', async () => {
    listChildFolders.mockResolvedValue([{ id: 'x', displayName: 'Existing' }]);

    const result = await handleCreateFolder({ name: 'Existing' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('already exists');
    expect(result.content[0].text).toContain('Next step:');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should handle missing parent folder', async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "NonExistent" not found. Use `folders` action=list ...')
    );

    const result = await handleCreateFolder({
      name: 'Subfolder',
      parentFolder: 'NonExistent',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
    expect(result.content[0].text).toContain('Next step:');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it("keeps the resolver's own next step for an ambiguous parent (#416 review)", async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "Archive" is ambiguous — 2 folders match:', {
        nextStep:
          'Disambiguate with one of the folder paths above (e.g. "Parent/Child") or its folderId.',
      })
    );

    const result = await handleCreateFolder({
      name: 'Child',
      parentFolder: 'Archive',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Next step: Disambiguate with one of the folder paths above'
    );
    expect(result.content[0].text).not.toContain('find the parent');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('marks an ambiguous parent as a refusal, without attempting a write', async () => {
    resolveFolder.mockRejectedValue(ownError('Folder name is ambiguous'));

    const result = await handleCreateFolder({
      name: 'Child',
      parentFolder: 'Archive',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ambiguous');
    expect(result.content[0].text).toContain('Next step:');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('marks a create response without a folder ID as an error', async () => {
    listChildFolders.mockResolvedValue([]);
    callGraphAPI.mockResolvedValue({});

    const result = await handleCreateFolder({ name: 'NoId' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("didn't return a folder ID");
    expect(result._meta?.folderId).toBeUndefined();
  });

  it('should require folder name', async () => {
    const result = await handleCreateFolder({});

    expect(result.content[0].text).toMatch(
      /^Folder name is required\.\n\nNext step: .*`name`/
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleCreateFolder({ name: 'Test' });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    listChildFolders.mockResolvedValue([]);
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleCreateFolder({ name: 'Test' });

    expect(result.content[0].text).toMatch(
      /^Error creating folder \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  it('reports a Graph failure while resolving the parent by status (#408)', async () => {
    resolveFolder.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
        ),
        { status: 404, graphCode: 'ErrorItemNotFound' }
      )
    );

    const result = await handleCreateFolder({
      name: 'Test',
      parentFolderId: 'p1',
    });

    expect(result.content[0].text).toContain(
      'Error creating folder (404 ErrorItemNotFound).'
    );
    expect(result.content[0].text).toContain('`folders` action=list');
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleMoveEmails', () => {
  it('should move emails to a target folder (by path)', async () => {
    resolveFolder.mockResolvedValue({
      id: 'target-folder-id',
      displayName: 'Delete',
      path: 'Triage/Delete',
      parentId: 'triage-id',
    });
    callGraphAPI.mockResolvedValue({});

    const result = await handleMoveEmails({
      emailIds: 'msg-1,msg-2',
      targetFolder: 'Triage/Delete',
    });

    expect(result.content[0].text).toContain('Successfully moved 2 email(s)');
    // Reports the resolved full path, not the raw input.
    expect(result.content[0].text).toContain('Triage/Delete');
  });

  it('should move emails by explicit targetFolderId', async () => {
    resolveFolder.mockResolvedValue({
      id: 'abc123',
      displayName: 'Archive',
      path: 'Archive',
      parentId: null,
    });
    callGraphAPI.mockResolvedValue({});

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolderId: 'abc123',
    });

    expect(result.content[0].text).toContain('Successfully moved 1 email(s)');
    expect(resolveFolder).toHaveBeenCalledWith(mockAccessToken, {
      name: '',
      id: 'abc123',
      mailbox: null,
      forChange: true,
      params: { path: 'targetFolder', id: 'targetFolderId' },
    });
  });

  it('should handle target folder not found', async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "NonExistent" not found. Use `folders` action=list ...')
    );

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'NonExistent',
    });

    expect(result.content[0].text).toContain('not found');
    // #416: nothing was moved, so it is an error with the resolver's step.
    expect(result.isError).toBe(true);
  });

  it("passes the resolver's next step on when the target isn't found (#416)", async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "Nope" not found.', { nextStep: 'List folders first.' })
    );

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'Nope',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Folder "Nope" not found.\n\nNext step: List folders first.'
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should surface an ambiguity error from the resolver', async () => {
    resolveFolder.mockRejectedValue(
      ownError(
        'Folder "Delete" is ambiguous — 2 folders match:\n  - Triage/Delete  (folderId: a)\n  - Old/Delete  (folderId: b)'
      )
    );

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'Delete',
    });

    expect(result.content[0].text).toContain('ambiguous');
    expect(result.content[0].text).toContain('Triage/Delete');
  });

  it('refuses an ambiguous target with its next step and moves nothing (#416 review)', async () => {
    resolveFolder.mockRejectedValue(
      ownError(
        'Folder "Delete" is ambiguous — 2 folders match:\n  - Triage/Delete  (folderId: a)\n  - Old/Delete  (folderId: b)',
        {
          nextStep:
            'Disambiguate with one of the folder paths above (e.g. "Parent/Child") or its folderId.',
        }
      )
    );

    const result = await handleMoveEmails({
      emailIds: 'msg-1,msg-2',
      targetFolder: 'Delete',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Old/Delete');
    expect(result.content[0].text).toContain(
      '\n\nNext step: Disambiguate with one of the folder paths above'
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should handle partial failures', async () => {
    resolveFolder.mockResolvedValue({
      id: 'target-id',
      displayName: 'Archive',
      path: 'Archive',
      parentId: null,
    });
    callGraphAPI
      .mockResolvedValueOnce({}) // First email succeeds
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
          ),
          { status: 404, graphCode: 'ErrorItemNotFound' }
        )
      ); // Second fails

    const result = await handleMoveEmails({
      emailIds: 'msg-1,msg-2',
      targetFolder: 'Archive',
    });

    expect(result.content[0].text).toContain('Successfully moved 1');
    expect(result.content[0].text).toContain('Failed to move 1');
    // Per message: status and code only (#408), numbered by its place in
    // `emailIds`: the second email failed (P6).
    expect(result.content[0].text).toContain(
      'Email 2 (ID `msg-2`): 404 ErrorItemNotFound'
    );
    expect(result.content[0].text).not.toContain('Email 1 ');
    expect(JSON.stringify(result)).not.toContain('secret body text');
  });

  it('should surface the NEW message ID returned by the move', async () => {
    resolveFolder.mockResolvedValue({
      id: 'target-id',
      displayName: 'Archive',
      path: 'Archive',
      parentId: null,
    });
    callGraphAPI.mockResolvedValue({ id: 'msg-1-new' });

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'Archive',
    });

    expect(result._meta.moved).toEqual([
      { oldId: 'msg-1', newId: 'msg-1-new' },
    ]);
    expect(result.content[0].text).toContain('msg-1 -> msg-1-new');
  });

  it('reports an unknown new ID when the move returns no body', async () => {
    resolveFolder.mockResolvedValue({
      id: 'target-id',
      displayName: 'Archive',
      path: 'Archive',
      parentId: null,
    });
    callGraphAPI.mockResolvedValue(undefined);

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'Archive',
    });

    expect(result._meta.moved).toEqual([{ oldId: 'msg-1', newId: null }]);
    expect(result.content[0].text).toContain('search-emails');
  });

  it('should require email IDs', async () => {
    const result = await handleMoveEmails({ targetFolder: 'Archive' });

    expect(result.content[0].text).toContain('Email IDs are required');
  });

  it('should require a target folder or id', async () => {
    const result = await handleMoveEmails({ emailIds: 'msg-1' });

    expect(result.content[0].text).toContain('Target folder is required');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleMoveEmails({
      emailIds: 'msg-1',
      targetFolder: 'Archive',
    });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('handleGetFolderStats', () => {
  it('should return folder statistics', async () => {
    resolveFolder.mockResolvedValue({
      id: 'inbox-id',
      displayName: 'Inbox',
      path: 'Inbox',
      parentId: null,
    });
    callGraphAPI
      .mockResolvedValueOnce({
        // folder details
        id: 'inbox-id',
        displayName: 'Inbox',
        totalItemCount: 42,
        unreadItemCount: 5,
        childFolderCount: 0,
      })
      .mockResolvedValueOnce({
        // newest email
        value: [{ receivedDateTime: '2024-01-15T10:00:00Z' }],
      })
      .mockResolvedValueOnce({
        // oldest email
        value: [{ receivedDateTime: '2024-01-01T08:00:00Z' }],
      });

    const result = await handleGetFolderStats({});

    expect(result.content[0].text).toContain('Inbox');
    expect(result.content[0].text).toContain('42');
    expect(result._meta.totalItems).toBe(42);
  });

  it('should resolve stats by a nested path', async () => {
    resolveFolder.mockResolvedValue({
      id: 'nested-id',
      displayName: 'Delete',
      path: 'Triage/Delete',
      parentId: 'triage-id',
    });
    callGraphAPI.mockResolvedValueOnce({
      id: 'nested-id',
      displayName: 'Delete',
      totalItemCount: 3,
      unreadItemCount: 0,
      childFolderCount: 0,
    });

    const result = await handleGetFolderStats({
      folder: 'Triage/Delete',
      outputVerbosity: 'minimal',
    });

    expect(resolveFolder).toHaveBeenCalledWith(mockAccessToken, {
      name: 'Triage/Delete',
      id: '',
      mailbox: null,
      params: { path: 'folder', id: 'folderId' },
    });
    expect(result._meta.folderId).toBe('nested-id');
  });

  it('should handle folder not found', async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "NonExistent" not found. Use `folders` action=list ...')
    );

    const result = await handleGetFolderStats({ folder: 'NonExistent' });

    expect(result.content[0].text).toContain('not found');
  });

  it('should handle minimal verbosity', async () => {
    resolveFolder.mockResolvedValue({
      id: 'inbox-id',
      displayName: 'Inbox',
      path: 'Inbox',
      parentId: null,
    });
    callGraphAPI.mockResolvedValueOnce({
      id: 'inbox-id',
      displayName: 'Inbox',
      totalItemCount: 10,
      unreadItemCount: 2,
    });

    const result = await handleGetFolderStats({
      folder: 'inbox',
      outputVerbosity: 'minimal',
    });

    expect(result.content[0].text).toMatch(/Inbox.*10 items.*2 unread/);
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetFolderStats({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    resolveFolder.mockResolvedValue({
      id: 'inbox-id',
      displayName: 'Inbox',
      path: 'Inbox',
      parentId: null,
    });
    callGraphAPI.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleGetFolderStats({});

    expect(result.content[0].text).toMatch(
      /^Error getting folder stats \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleDeleteFolder', () => {
  it('deletes a non-protected folder (resolved by name/path)', async () => {
    resolveFolder.mockResolvedValue({
      id: 'old-id',
      displayName: 'Old',
      path: 'Archive/Old',
      wellKnownName: null,
      parentId: 'archive-id',
    });
    answerWellKnown(callGraphAPI, {});

    const result = await handleDeleteFolder({ folderName: 'Archive/Old' });

    expect(result.content[0].text).toContain('deleted successfully');
    expect(result.content[0].text).toContain('Archive/Old');
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'DELETE',
      'me/mailFolders/old-id'
    );
  });

  it('blocks deleting a protected folder by literal name', async () => {
    const result = await handleDeleteFolder({ folderName: 'Inbox' });

    expect(result.content[0].text).toContain('Cannot delete protected folder');
    // Never resolved or deleted.
    expect(resolveFolder).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('blocks deleting a system folder by display-name variant / alias', async () => {
    // The WELL_KNOWN-based guard catches "Sent Items", "junk", "spam", etc.,
    // not just the Graph names.
    const sent = await handleDeleteFolder({ folderName: 'Sent Items' });
    expect(sent.content[0].text).toContain('Cannot delete protected folder');

    const junk = await handleDeleteFolder({ folderName: 'spam' });
    expect(junk.content[0].text).toContain('Cannot delete protected folder');

    expect(resolveFolder).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('requires folderId or folderName', async () => {
    const result = await handleDeleteFolder({});

    expect(result.content[0].text).toContain(
      'Either folderId or folderName is required'
    );
  });

  it('surfaces a resolver not-found error', async () => {
    resolveFolder.mockRejectedValue(
      ownError('Folder "Ghost" not found. Use `folders` action=list ...')
    );

    const result = await handleDeleteFolder({ folderName: 'Ghost' });

    expect(result.content[0].text).toContain('not found');
  });
});

// #274: folders delete dryRun counts what would be lost (items and
// subfolders, all the way down) and deletes nothing.
describe('handleDeleteFolder dryRun', () => {
  const OLD = {
    id: 'old-id',
    displayName: 'Old',
    path: 'Archive/Old',
    wellKnownName: null,
    parentId: 'archive-id',
  };

  const writeCalls = () =>
    callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

  const folder = (id, totalItemCount, childFolderCount = 0, unread = 0) => ({
    id,
    displayName: id,
    totalItemCount,
    unreadItemCount: unread,
    childFolderCount,
  });

  beforeEach(() => {
    resolveFolder.mockResolvedValue(OLD);
  });

  it('names the folder and counts items and subfolders that would be lost', async () => {
    answerWellKnown(callGraphAPI, folder('old-id', 42, 2, 5));
    const children = {
      'old-id': [folder('c1', 10, 1), folder('c2', 7)],
      c1: [folder('g1', 3)],
    };
    listChildFolders.mockImplementation((_token, parentId) =>
      Promise.resolve(children[parentId] || [])
    );

    const result = await handleDeleteFolder({
      folderName: 'Archive/Old',
      dryRun: true,
    });

    expect(writeCalls()).toEqual([]);
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/mailFolders/old-id',
      null,
      expect.objectContaining({
        $select: expect.stringContaining('totalItemCount'),
      })
    );
    const text = result.content[0].text;
    expect(text).toMatch(/^DRY RUN — nothing was changed\./);
    expect(text).toContain(
      "Deletes folder 'Archive/Old' and everything in it: 42 items (5 unread), plus 3 subfolders holding 20 more items."
    );
    expect(text).toContain("doesn't go to Deleted Items");
    expect(result._meta).toMatchObject({
      dryRun: true,
      folderId: 'old-id',
      items: 42,
      subfolders: 3,
      subfolderItems: 20,
    });
  });

  it('says when the folder is empty', async () => {
    answerWellKnown(callGraphAPI, folder('old-id', 0, 0));

    const result = await handleDeleteFolder({
      folderId: 'old-id',
      dryRun: true,
    });

    expect(listChildFolders).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain(
      "Deletes folder 'Archive/Old'. It's empty: no items or subfolders."
    );
  });

  it('reports "at least" when the subfolder walk hits its cap', async () => {
    answerWellKnown(callGraphAPI, folder('old-id', 1, 150));
    listChildFolders.mockImplementation((_token, parentId) =>
      Promise.resolve(
        parentId === 'old-id'
          ? Array.from({ length: 150 }, (_, i) => folder(`c${i}`, 1, 1))
          : [folder(`${parentId}-child`, 1)]
      )
    );

    const result = await handleDeleteFolder({
      folderId: 'old-id',
      dryRun: true,
    });

    expect(writeCalls()).toEqual([]);
    expect(result.content[0].text).toMatch(/plus at least \d+ subfolders/);
    expect(result._meta.partial).toBe(true);
  });

  it('still refuses a protected folder on a dry run', async () => {
    const result = await handleDeleteFolder({
      folderName: 'Inbox',
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('without dryRun still deletes', async () => {
    answerWellKnown(callGraphAPI, {});

    await handleDeleteFolder({ folderName: 'Archive/Old' });

    expect(writeCalls()).toEqual([
      [mockAccessToken, 'DELETE', 'me/mailFolders/old-id'],
    ]);
  });

  it('schema exposes a boolean dryRun and the description fits 1,024 characters', () => {
    const tool = folderTools.find((t) => t.name === 'folders');
    expect(tool.inputSchema.properties.dryRun.type).toBe('boolean');
    expect(tool.inputSchema.properties.dryRun.description).toMatch(
      /^Preview only/
    );
    expect(tool.description.length).toBeLessThanOrEqual(1024);
  });
});
