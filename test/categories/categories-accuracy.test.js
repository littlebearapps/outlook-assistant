/**
 * #583: an update that stored nothing must not say it was applied, a failed
 * read-back is not a failed update, Focused Inbox addresses are trimmed, and
 * the set reply only says what was saved.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const {
  handleUpdateCategory,
  handleSetFocusedInboxOverride,
} = require('../../categories');

const OLD_CATEGORY = {
  id: 'cat-1',
  displayName: 'Team',
  color: 'preset0',
};

const OVERRIDE = {
  id: 'override-1',
  classifyAs: 'focused',
  senderEmailAddress: { address: 'news@example.com', name: 'News' },
};

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  console.error.mockRestore();
});

test('an update that stored nothing does not start with "Category updated!"', async () => {
  callGraphAPI.mockResolvedValueOnce({}).mockResolvedValueOnce(OLD_CATEGORY);

  const result = await handleUpdateCategory({
    id: 'cat-1',
    displayName: 'X',
  });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Category update was not applied.');
  expect(result.content[0].text).not.toContain('Category updated!');
  expect(result.content[0].text).toContain('Requested name `X`');
});

test('a failed read-back says the update was accepted but could not be confirmed', async () => {
  callGraphAPI.mockResolvedValueOnce({}).mockRejectedValueOnce({
    status: 500,
    body: { error: { code: 'InternalServerError', message: 'boom' } },
  });

  const result = await handleUpdateCategory({
    id: 'cat-1',
    displayName: 'X',
  });

  expect(result.content[0].text).toContain(
    'Category update was accepted, but it could not be confirmed.'
  );
  expect(result.content[0].text).not.toContain('Error updating category');
  expect(result._meta.confirmed).toBe(false);
});

test('spaces around an address update the existing override with the trimmed address', async () => {
  callGraphAPI
    .mockResolvedValueOnce({ value: [OVERRIDE] })
    .mockResolvedValueOnce(OVERRIDE);

  const result = await handleSetFocusedInboxOverride({
    action: 'set',
    emailAddress: ' news@example.com ',
    classifyAs: 'focused',
  });

  expect(callGraphAPI.mock.calls[1][1]).toBe('PATCH');
  expect(callGraphAPI.mock.calls[1][3].senderEmailAddress.address).toBe(
    'news@example.com'
  );
  expect(result.content[0].text).toContain('was saved for');
  expect(result.content[0].text).toContain('personal account');
  expect(result.content[0].text).not.toContain('will always go to');
});

test('a blank address is refused before sign-in', async () => {
  const result = await handleSetFocusedInboxOverride({
    action: 'set',
    emailAddress: '   ',
  });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('Email address is required.');
  expect(ensureAuthenticated).not.toHaveBeenCalled();
});

test('spaces around an address still delete the existing override', async () => {
  callGraphAPI
    .mockResolvedValueOnce({ value: [OVERRIDE] })
    .mockResolvedValueOnce({});

  const result = await handleSetFocusedInboxOverride({
    action: 'delete',
    emailAddress: ' news@example.com ',
  });

  expect(callGraphAPI.mock.calls[1][1]).toBe('DELETE');
  expect(callGraphAPI.mock.calls[1][2]).toContain('override-1');
  expect(result.content[0].text).toContain(
    'Removed override for news@example.com'
  );
});
