/**
 * folders delete dryRun with the real resolver (#274): one read of the
 * folder, and a readable name even when Graph leaves displayName out.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const handleDeleteFolder = require('../../folder/delete');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { answerWellKnown } = require('../helpers/well-known-folders');

const folderReads = (id) =>
  callGraphAPI.mock.calls.filter(
    ([, method, path]) => method === 'GET' && path === `me/mailFolders/${id}`
  );

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('token');
});

test('reads the folder once when addressed by ID', async () => {
  answerWellKnown(callGraphAPI, {
    id: 'fid-1',
    displayName: 'Old',
    totalItemCount: 4,
    unreadItemCount: 1,
    childFolderCount: 0,
  });

  const result = await handleDeleteFolder({ folderId: 'fid-1', dryRun: true });

  expect(folderReads('fid-1')).toHaveLength(1);
  expect(result.content[0].text).toContain(
    "Deletes folder 'Old' and everything in it: 4 items (1 unread)."
  );
  expect(result._meta).toMatchObject({ dryRun: true, items: 4 });
});

test('never prints "undefined" for a folder with no displayName', async () => {
  answerWellKnown(callGraphAPI, {
    id: 'fid-1',
    totalItemCount: 0,
    childFolderCount: 0,
  });

  for (const dryRun of [true, undefined]) {
    const result = await handleDeleteFolder({ folderId: 'fid-1', dryRun });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).not.toContain('undefined');
    expect(result.content[0].text).toContain('fid-1');
  }
});

test('an answer with no id is refused, never previewed or deleted (#442)', async () => {
  answerWellKnown(callGraphAPI, { totalItemCount: 0, childFolderCount: 0 });

  for (const dryRun of [true, undefined]) {
    const result = await handleDeleteFolder({ folderId: 'fid-1', dryRun });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('undefined');
    expect(result.content[0].text).toContain('fid-1');
  }
  expect(callGraphAPI.mock.calls.every(([, method]) => method === 'GET')).toBe(
    true
  );
});
