/**
 * `sequence` is a whole number of at least 1 for reorder, create and update
 * (#446). A fraction used to reach Graph on reorder, taking a session slot,
 * and was rounded down on the other two.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
}));

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { callGraphAPI } = require('../../utils/graph-api');

const dispatch = createRequestHandler(TOOLS);

async function run(args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'manage-rules', arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

const RULE = { id: 'AAMkRule=', displayName: 'Bills', sequence: 3 };
const written = () =>
  callGraphAPI.mock.calls
    .filter(([, method]) => method !== 'GET')
    .map((call) => call[3]);

let signIn;
const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  callGraphAPI.mockImplementation((_t, method) =>
    Promise.resolve(method === 'GET' ? { value: [RULE] } : RULE)
  );
});
afterEach(() => {
  jest.restoreAllMocks();
});

const CALLS = {
  reorder: { action: 'reorder', ruleId: RULE.id },
  create: {
    action: 'create',
    name: 'New',
    containsSubject: 'x',
    markAsRead: true,
  },
  update: { action: 'update', ruleId: RULE.id, name: 'Renamed' },
};

describe.each(Object.keys(CALLS))('%s', (action) => {
  test.each([[2.5], ['2.5'], [0], ['0'], [-1], [0.5], ['first'], ['Infinity']])(
    'refuses %j before sign-in',
    async (sequence) => {
      const { text, isError } = await run({ ...CALLS[action], sequence });
      expect(isError).toBe(true);
      expect(text).toMatch(/sequence/);
      expect(text).toMatch(/integer|at least 1/);
      expect(text).toMatch(/\n\nNext step: /);
      expect(signIn).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each([
    [5, 5],
    ['5', 5],
    [1, 1],
  ])('sends %j as the whole number %j', async (sequence, sent) => {
    expect((await run({ ...CALLS[action], sequence })).isError).toBeUndefined();
    expect(written()).toEqual([expect.objectContaining({ sequence: sent })]);
  });
});

test('a sequence of 0 is ignored where the action takes none', async () => {
  for (const action of ['list', 'delete']) {
    const { isError } = await run({ action, ruleId: RULE.id, sequence: 0 });
    expect(isError).toBeUndefined();
  }
});

test('null leaves the sequence out of an update and automatic on create', async () => {
  await run({ ...CALLS.update, sequence: null });
  await run({ ...CALLS.create, sequence: null });
  const [update, create] = written();
  expect(update).toEqual({ displayName: 'Renamed' });
  expect(create.sequence).toBe(100);
});

test('reorder without a sequence says what it needs', async () => {
  for (const sequence of [undefined, null]) {
    const { text, isError } = await run({ ...CALLS.reorder, sequence });
    expect(isError).toBe(true);
    expect(text).toMatch(/`sequence` is required/);
    expect(text).toMatch(/\n\nNext step: /);
  }
  expect(signIn).not.toHaveBeenCalled();
});

test('the dry run refuses the same values', async () => {
  for (const action of ['create', 'update']) {
    const { isError } = await run({
      ...CALLS[action],
      sequence: 2.5,
      dryRun: true,
    });
    expect(isError).toBe(true);
  }
});
