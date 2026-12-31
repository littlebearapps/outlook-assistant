// manage-rules (#440): a moveToFolder or copyToFolder that can't be resolved
// used to be dropped with a note when the rule had any other action. On
// update the PATCH replaces every action, so the rule lost its move. The
// whole create or update is now refused before the write and before it uses a
// session-limit slot, dry runs included. The real folder resolver runs here.

jest.mock('../../utils/graph-api');
jest.mock('../../auth', () => ({ ensureAuthenticated: jest.fn() }));

const LIMIT_ENV = 'OUTLOOK_MAX_MANAGE_RULES_PER_SESSION';
const STALE_ID = `AAMkAG${'x'.repeat(80)}`;

const existingRule = {
  id: 'rule-1',
  displayName: 'File newsletters',
  isEnabled: true,
  sequence: 1,
  conditions: { subjectContains: ['newsletter'] },
  actions: { moveToFolder: 'old-folder-id' },
};

const folder = (id, displayName, childFolderCount = 0) => ({
  id,
  displayName,
  parentFolderId: 'root',
  childFolderCount,
});

/** The mailbox: Receipts, A/Dup and B/Dup, plus one rule. */
function fakeGraph(method, path) {
  if (method !== 'GET') return { ...existingRule, id: 'rule-1' };
  if (path.endsWith('/messageRules')) return { value: [existingRule] };
  if (path === 'me/mailFolders') {
    return {
      value: [
        folder('receipts-id', 'Receipts'),
        folder('a-id', 'A', 1),
        folder('b-id', 'B', 1),
      ],
    };
  }
  if (path === 'me/mailFolders/receipts-id/childFolders') {
    return { value: [] };
  }
  if (path === 'me/mailFolders/a-id/childFolders') {
    return { value: [folder('a-dup-id', 'Dup')] };
  }
  if (path === 'me/mailFolders/b-id/childFolders') {
    return { value: [folder('b-dup-id', 'Dup')] };
  }
  if (path === `me/mailFolders/${STALE_ID}`) {
    throw Object.assign(new Error('not found'), {
      status: 404,
      graphCode: 'ErrorItemNotFound',
    });
  }
  throw new Error(`Unexpected GET ${path}`);
}

let callGraphAPI;
let handlers;
let savedLimit;

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  savedLimit = process.env[LIMIT_ENV];
  delete process.env[LIMIT_ENV];
  jest.resetModules();
  mockSinglePage();
  ({ callGraphAPI } = require('../../utils/graph-api'));
  const { ensureAuthenticated } = require('../../auth');
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockImplementation(
    (_token, method, path) =>
      new Promise((resolve) => {
        resolve(fakeGraph(method, path));
      })
  );
  const create = require('../../rules/create');
  const update = require('../../rules/update');
  handlers = {
    create: (args) =>
      create({ name: 'New rule', containsSubject: 'newsletter', ...args }),
    update: (args) => update({ ruleName: 'File newsletters', ...args }),
  };
});

afterEach(() => {
  if (savedLimit === undefined) delete process.env[LIMIT_ENV];
  else process.env[LIMIT_ENV] = savedLimit;
});

const writes = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

const UNRESOLVED = [
  ['an unknown name', 'Typo', 'Target folder "Typo" not found.'],
  ['an unknown path', 'Receipts/Typo', '"Receipts/Typo" not found.'],
  ['an ambiguous name', 'Dup', 'A/Dup  (folderId: a-dup-id)'],
  ['a stale ID', STALE_ID, 'not found'],
  ['a blank name', '  ', 'A folder name, path, or ID is required.'],
];

describe.each(['create', 'update'])('%s with an unresolved folder', (op) => {
  describe.each([
    ['real call', undefined],
    ['dry run', true],
  ])('%s', (_label, dryRun) => {
    test.each(UNRESOLVED)(
      '%s refuses the whole rule beside another action',
      async (_case, name, expected) => {
        const result = await handlers[op]({
          moveToFolder: name,
          markAsRead: true,
          dryRun,
        });
        const text = result.content[0].text;
        expect(result.isError).toBe(true);
        expect(text).toContain(expected);
        expect(text).toContain('Next step: Nothing was saved.');
        expect(text).toContain('`moveToFolder`');
        expect(writes()).toEqual([]);
      }
    );

    test('one good folder does not save the rule without the bad one', async () => {
      const result = await handlers[op]({
        moveToFolder: 'Receipts',
        copyToFolder: 'Typo',
        dryRun,
      });
      const text = result.content[0].text;
      expect(result.isError).toBe(true);
      expect(text).toContain('Copy-to folder "Typo" not found.');
      expect(text).toContain('`copyToFolder`');
      expect(text).not.toContain('`moveToFolder`');
      expect(writes()).toEqual([]);
    });
  });

  test('the refusal uses no session-limit slot', async () => {
    process.env[LIMIT_ENV] = '1';
    const refused = await handlers[op]({
      moveToFolder: 'Typo',
      markAsRead: true,
    });
    expect(refused.isError).toBe(true);
    const saved = await handlers[op]({
      moveToFolder: 'Receipts',
      markAsRead: true,
    });
    expect(saved.isError).toBeUndefined();
    expect(writes()).toHaveLength(1);
    expect(writes()[0][3].actions).toEqual({
      moveToFolder: 'receipts-id',
      markAsRead: true,
    });
  });
});
