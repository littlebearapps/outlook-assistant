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
  const realId =
    id === 'msgfolderroot' ? 'root-id' : SYSTEM[id.toLowerCase()]?.[0] || id;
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

  test('401 is reported as such', async () => {
    fakeMailbox('me', {
      outbox: graphError(401, 'InvalidAuthenticationToken'),
    });
    const result = await handleDeleteFolder(projects);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Authentication');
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

// A path given as the ID read a collection, whose answer has no `id`, so the
// caller's own string stood in for it, passed the check and was deleted.
describe('a folderId that is not one folder ID', () => {
  test.each([
    'inbox/messages',
    'inbox/childFolders',
    'sentitems/messages',
    '/inbox',
    'inbox%2Fmessages',
    'inbox%252fmessages',
    'inbox\\messages',
    'inbox?$select=id',
    'inbox%3Fx',
    'inbox#x',
    'projects-id/childFolders',
  ])('%j is refused before sign-in', async (folderId) => {
    for (const dryRun of [undefined, true]) {
      const result = await handleDeleteFolder({ folderId, dryRun });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("isn't a folder ID");
      expect(result.content[0].text).toContain('Nothing was deleted.');
      expect(result.content[0].text).toMatch(/\n\nNext step: .*folderName/);
    }
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test.each([{}, { displayName: 'Projects' }, { value: [] }, null])(
    'an answer without an ID (%j) deletes nothing',
    async (body) => {
      const usual = callGraphAPI.getMockImplementation();
      callGraphAPI.mockImplementation((token, method, path) =>
        path === 'me/mailFolders/odd-id'
          ? Promise.resolve(body)
          : usual(token, method, path)
      );
      for (const dryRun of [undefined, true]) {
        const result = await handleDeleteFolder({ folderId: 'odd-id', dryRun });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('nothing was deleted');
        expect(result.content[0].text).toMatch(/\n\nNext step: /);
      }
      expect(deletes()).toEqual([]);
    }
  );
});

// A delegate of part of a shared mailbox gets 403 on the system folders that
// weren't shared. A folder this sign-in can read isn't one of those.
describe('403 on system folders', () => {
  enableSharedMailbox();
  const DENIED = graphError(403, 'ErrorAccessDenied');
  const users = `users/${MAILBOX}`;
  const deny = (...names) =>
    fakeMailbox(users, Object.fromEntries(names.map((n) => [n, DENIED])));
  const remove = (args) =>
    handleDeleteFolder({ ...args, sharedMailbox: MAILBOX });

  test.each([
    ['by ID', { folderId: 'projects-id' }],
    ['by name', { folderName: 'Projects' }],
    ['by path', { folderName: 'Projects/Archive' }],
  ])('a readable folder %s is still deleted', async (_name, args) => {
    deny('sentitems', 'drafts', 'outbox');
    expect((await remove({ ...args, dryRun: true })).isError).toBeUndefined();
    expect(deletes()).toEqual([]);
    expect((await remove(args)).isError).toBeUndefined();
    expect(deletes()).toHaveLength(1);
  });

  test('also when no system folder can be read', async () => {
    deny(...Object.keys(SYSTEM), 'msgfolderroot');
    expect((await remove({ folderId: 'projects-id' })).isError).toBeUndefined();
    expect(deletes()).toHaveLength(1);
  });

  test('the system folders that can be read are still protected', async () => {
    deny('sentitems', 'outbox');
    expectProtected(await remove({ folderId: 'inbox-id' }), 'Inbox');
    expectProtected(await remove({ folderId: 'root-id' }));
  });

  test('without the Inbox, the root folder is still protected', async () => {
    deny('inbox');
    expectProtected(await remove({ folderId: 'root-id' }));
    expectProtected(await remove({ folderId: 'root-id', dryRun: true }));
  });

  test('a folder only seen in a listing is read before it counts', async () => {
    // Listed, but its own read is refused: it could be the refused one.
    deny('sentitems', 'sent-id');
    for (const dryRun of [undefined, true]) {
      const result = await remove({ folderName: SYSTEM.sentitems[1], dryRun });
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toContain("Couldn't check whether");
      expect(text).toContain('so nothing was deleted (403 ErrorAccessDenied)');
      expect(text).not.toContain('Access denied to shared mailbox');
      expect(text).toMatch(/\n\nNext step: /);
    }
    expect(deletes()).toEqual([]);
  });

  test('another failure beside a 403 still deletes nothing', async () => {
    fakeMailbox(users, {
      sentitems: DENIED,
      outbox: graphError(503, 'ServiceUnavailable'),
    });
    const result = await remove({ folderId: 'projects-id' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('so nothing was deleted');
    expect(deletes()).toEqual([]);
  });

  test('nor does a root folder that cannot be checked', async () => {
    fakeMailbox(users, {
      inbox: DENIED,
      msgfolderroot: graphError(503, 'ServiceUnavailable'),
    });
    const result = await remove({ folderId: 'projects-id' });
    expect(result.isError).toBe(true);
    expect(deletes()).toEqual([]);
  });
});
