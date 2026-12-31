/**
 * `manage-rules` list shows each rule's ID (#489).
 *
 * The description promised it, and the "not found" and shared-name (#441)
 * refusals send the caller to an ID, but the list never printed one.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { rulesTools } = require('../../rules');

const RULES = [
  { id: 'AQAAAJ5dZqB=', displayName: 'dup', sequence: 2, isEnabled: false },
  { id: 'AQAAAJ5dZqA=', displayName: 'dup', sequence: 2, isEnabled: true },
  { id: 'AQAAAJ5dZqC=', displayName: 'Other', sequence: 1, isEnabled: true },
];

const run = (args) => rulesTools[0].handler(args);

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  ensureAuthenticated.mockResolvedValue('token');
  callGraphAPI
    .mockReset()
    .mockImplementation((_t, method) =>
      Promise.resolve(method === 'GET' ? { value: RULES } : {})
    );
});

describe.each([{}, { includeDetails: true }])('list with %j', (extra) => {
  test('shows every ID beside its rule', async () => {
    const text = (await run({ action: 'list', ...extra })).content[0].text;
    expect(text).toMatch(/^\[1\] Other .*`AQAAAJ5dZqC=`$/m);
    expect(text).toMatch(/^\[2\] dup \(Disabled\) .*`AQAAAJ5dZqB=`$/m);
    expect(text).toMatch(/^\[2\] dup - ID `AQAAAJ5dZqA=`$/m);
  });

  test('lists the rules in _meta, in the same order', async () => {
    const { _meta } = await run({ action: 'list', ...extra });
    expect(_meta.rules).toEqual([
      { id: 'AQAAAJ5dZqC=', name: 'Other', sequence: 1, isEnabled: true },
      { id: 'AQAAAJ5dZqB=', name: 'dup', sequence: 2, isEnabled: false },
      { id: 'AQAAAJ5dZqA=', name: 'dup', sequence: 2, isEnabled: true },
    ]);
  });
});

test('an empty list has no rules in _meta', async () => {
  callGraphAPI.mockResolvedValue({ value: [] });
  expect((await run({ action: 'list' }))._meta.rules).toEqual([]);
});

test.each([
  ['update', { isEnabled: false }, 'PATCH'],
  ['reorder', { sequence: 5 }, 'PATCH'],
  ['delete', {}, 'DELETE'],
])('an ID read from the list works in %s', async (action, args, method) => {
  const { text } = (await run({ action: 'list' })).content[0];
  const ruleId = /^\[2\] dup \(Disabled\) .*`([^`]+)`$/m.exec(text)[1];

  const result = await run({ action, ruleId, ...args });

  expect(result.isError).toBeUndefined();
  const writes = callGraphAPI.mock.calls.filter(([, m]) => m !== 'GET');
  expect(writes).toHaveLength(1);
  expect(writes[0][1]).toBe(method);
  expect(decodeURIComponent(writes[0][2])).toMatch(/\/AQAAAJ5dZqB=$/);
});
