// folders delete (#442): the protected-folder guard compared only the literal
// folderName, so "Inbox/", "/inbox", a localised name and the folder's own ID
// all got past it. It now also checks the resolved folder's ID against the
// mailbox's well-known folders. The real resolver runs here.

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const handleDeleteFolder = require('../../folder/delete');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

const MAILBOX = 'team@example.com';

// A French mailbox: every system folder has a localised display name.
const SYSTEM = {
  inbox: ['inbox-id', 'Boîte de réception', 'Inbox'],
  drafts: ['drafts-id', 'Brouillons', 'Drafts'],
  sentitems: ['sent-id', 'Éléments envoyés', 'Sent Items'],
  deleteditems: ['deleted-id', 'Éléments supprimés', 'Deleted Items'],
  junkemail: ['junk-id', 'Courrier indésirable', 'Junk Email'],
  archive: ['archive-id', 'Archives', 'Archive'],
  outbox: ['outbox-id', "Boîte d'envoi", 'Outbox'],
};
const record = (id, displayName, parentFolderId = 'root-id', children = 0) => ({
  id,
  displayName,
  parentFolderId,
  childFolderCount: children,
  totalItemCount: 3,
  unreadItemCount: 0,
});
const CUSTOM = [
  record('projects-id', 'Projects', 'root-id', 2),
  record('own-archive-id', 'Archive', 'projects-id'),
  record('own-inbox-id', 'Inbox', 'projects-id'),
  record('own-under-inbox-id', 'Inbox', 'inbox-id'),
];
const ALL = [
  ...Object.values(SYSTEM).map(([id, name]) =>
    record(id, name, 'root-id', id === 'inbox-id' ? 1 : 0)
  ),
  ...CUSTOM,
  record('root-id', 'Top of Information Store', 'mailbox-id', 8),
];

const graphError = (status, graphCode) =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"message":"secret body text"}}`
    ),
    { status, graphCode }
  );

/** Graph's answer for a mailbox under `prefix`. */
function answer(prefix, failing, method, path) {
  if (!path.startsWith(`${prefix}/mailFolders`)) {
    throw new Error(`Wrong mailbox: ${path}`);
  }
  const [, id, rest] = path.slice(`${prefix}/mailFolders`.length).split('/');
  if (failing[id]) throw failing[id];
  if (method === 'DELETE') return {};
  if (method !== 'GET') throw new Error(`Unexpected ${method}`);
  const inFolder = (parent) => ALL.filter((f) => f.parentFolderId === parent);
  if (!id) return { value: inFolder('root-id') };
  const realId = SYSTEM[id.toLowerCase()]?.[0] || id;
  if (rest) return { value: inFolder(realId) };
  const found = ALL.find((f) => f.id === realId);
  if (!found) throw graphError(404, 'ErrorItemNotFound');
  return found;
}

/** The mailbox under `prefix`; `failing` maps a folder to its error. */
function fakeMailbox(prefix = 'me', failing = {}) {
  callGraphAPI.mockImplementation(
    (_token, method, path) =>
      new Promise((resolve) => {
        resolve(answer(prefix, failing, method, path));
      })
  );
}

const deletes = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

beforeEach(() => {
  jest.resetAllMocks();
  ensureAuthenticated.mockResolvedValue('token');
  fakeMailbox();
});

function expectProtected(result, name) {
  const text = result.content[0].text;
  expect(result.isError).toBe(true);
  expect(text).toContain('Cannot delete protected folder');
  if (name) expect(text).toContain(name);
  expect(text).toMatch(/\n\nNext step: /);
  expect(deletes()).toEqual([]);
}

describe.each([
  ['a real delete', undefined],
  ['a dry run', true],
])('%s refuses', (_label, dryRun) => {
  test.each([
    'Inbox/',
    '/inbox',
    ' /INBOX/ ',
    '//Inbox//',
    'Sent Items/',
    '/Junk',
    'INBOX',
  ])('folderName %j before sign-in', async (folderName) => {
    expectProtected(await handleDeleteFolder({ folderName, dryRun }));
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test.each([
    'inbox',
    'SentItems',
    'deleteditems',
    ' archive ',
    'msgfolderroot',
  ])('the well-known name %j as folderId before sign-in', async (folderId) => {
    expectProtected(await handleDeleteFolder({ folderId, dryRun }));
    expect(ensureAuthenticated).not.toHaveBeenCalled();
  });

  test.each(Object.values(SYSTEM))(
    'the ID %s (%s)',
    async (folderId, _name, label) => {
      expectProtected(await handleDeleteFolder({ folderId, dryRun }), label);
    }
  );

  test.each(Object.values(SYSTEM))(
    '%s by its localised name %s',
    async (_id, folderName, label) => {
      expectProtected(await handleDeleteFolder({ folderName, dryRun }), label);
      expectProtected(
        await handleDeleteFolder({ folderName: `/${folderName}/`, dryRun }),
        label
      );
    }
  );

  test('the mailbox root by its ID', async () => {
    expectProtected(await handleDeleteFolder({ folderId: 'root-id', dryRun }));
  });
});

describe('shared mailboxes', () => {
  enableSharedMailbox();

  test('the IDs compared are the shared mailbox’s own', async () => {
    fakeMailbox(`users/${MAILBOX}`);
    expectProtected(
      await handleDeleteFolder({
        folderId: 'inbox-id',
        sharedMailbox: MAILBOX,
      }),
      'Inbox'
    );
    expectProtected(
      await handleDeleteFolder({ folderName: 'Inbox/', email: MAILBOX })
    );
    const own = await handleDeleteFolder({
      folderName: 'Projects/Archive',
      sharedMailbox: MAILBOX,
    });
    expect(own.isError).toBeUndefined();
    expect(deletes().map(([, , path]) => path)).toEqual([
      `users/${MAILBOX}/mailFolders/own-archive-id`,
    ]);
  });
});

describe("a user's own folder that shares a protected name", () => {
  test.each([
    [{ folderName: 'Projects/Archive' }, 'own-archive-id'],
    [{ folderName: '/projects/inbox/' }, 'own-inbox-id'],
    [{ folderName: 'Inbox/Inbox' }, 'own-under-inbox-id'],
    [{ folderId: 'own-archive-id' }, 'own-archive-id'],
  ])('%j is still deleted', async (args, id) => {
    const preview = await handleDeleteFolder({ ...args, dryRun: true });
    expect(preview.isError).toBeUndefined();
    expect(preview._meta.folderId).toBe(id);
    expect(deletes()).toEqual([]);

    const result = await handleDeleteFolder(args);
    expect(result.isError).toBeUndefined();
    expect(deletes()).toEqual([['token', 'DELETE', `me/mailFolders/${id}`]]);
  });
});

describe('when a well-known folder cannot be read', () => {
  const projects = { folderName: 'Projects' };

  test('a 404 means the mailbox has no such folder, so the delete runs', async () => {
    fakeMailbox('me', { archive: graphError(404, 'ErrorItemNotFound') });
    const result = await handleDeleteFolder(projects);
    expect(result.isError).toBeUndefined();
    expect(deletes()).toHaveLength(1);
  });

  test.each([
    ['503', graphError(503, 'ServiceUnavailable'), '503 ServiceUnavailable'],
    ['429', graphError(429, 'TooManyRequests'), '429 TooManyRequests'],
    ['400', graphError(400, 'ErrorInvalidRequest'), '400 ErrorInvalidRequest'],
    ['network error', new Error('Network error during API call: x'), ''],
  ])(
    '%s: nothing is deleted, and the error says why',
    async (_n, err, label) => {
      fakeMailbox('me', { outbox: err });
      for (const dryRun of [undefined, true]) {
        const result = await handleDeleteFolder({ ...projects, dryRun });
        const text = result.content[0].text;
        expect(result.isError).toBe(true);
        expect(text).toContain(
          "Couldn't check whether 'Projects' is a protected folder, so nothing was deleted"
        );
        expect(text).toContain(label);
        expect(text).toMatch(/\n\nNext step: /);
        expect(text).not.toContain('secret body text');
      }
      expect(deletes()).toEqual([]);
    }
  );

  test.each([
    ['401', graphError(401, 'InvalidAuthenticationToken'), 'Authentication'],
    ['403', graphError(403, 'ErrorAccessDenied'), '403 ErrorAccessDenied'],
  ])('%s is reported as such', async (_n, err, expected) => {
    fakeMailbox('me', { outbox: err });
    const result = await handleDeleteFolder(projects);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(expected);
    expect(deletes()).toEqual([]);
  });

  test('an answer without an ID is not taken as a pass', async () => {
    const usual = callGraphAPI.getMockImplementation();
    callGraphAPI.mockImplementation((token, method, path) =>
      path === 'me/mailFolders/outbox'
        ? Promise.resolve({})
        : usual(token, method, path)
    );
    const result = await handleDeleteFolder(projects);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('so nothing was deleted');
    expect(deletes()).toEqual([]);
  });
});
