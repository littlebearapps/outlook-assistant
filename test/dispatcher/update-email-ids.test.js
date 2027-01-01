/**
 * `update-email` given both `id` and `ids`: mark-read and mark-unread changed
 * only `id`, and the flag actions only `ids`, and each reported success. When
 * the two disagree the call is now refused, before sign-in.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIBatch: jest.fn(),
}));

const graph = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { batchThrough } = require('../helpers/graph-batch');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

const dispatch = createRequestHandler(TOOLS);
const MARK = ['mark-read', 'mark-unread'];
const FLAG = ['flag', 'unflag', 'complete'];
const each = (actions, cases) =>
  actions.flatMap((action) => cases.map((c) => [action, ...[c].flat()]));

let signIn;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  signIn = jest
    .spyOn(tokenStorage, 'getValidAccessToken')
    .mockResolvedValue('token');
  graph.callGraphAPI
    .mockReset()
    .mockResolvedValue({ flag: { flagStatus: 'flagged' } });
  graph.callGraphAPIBatch.mockImplementation(batchThrough(graph.callGraphAPI));
});
afterEach(() => jest.restoreAllMocks());

/** One call, and the messages it changed. */
async function update(args) {
  const { isError, content } = await dispatch({
    method: 'tools/call',
    params: { name: 'update-email', arguments: args },
    id: 1,
  });
  const calls = graph.callGraphAPI.mock.calls;
  const idsFor = (method) =>
    calls
      .filter(([, verb]) => verb === method)
      .map(([, , path]) => /messages\/(.*)$/.exec(path)[1]);
  const changed = idsFor('PATCH');
  const reads = args.action === 'complete' ? changed : [];
  expect(idsFor('GET')).toEqual(reads);
  expect(calls).toHaveLength(reads.length + changed.length);
  return { isError: Boolean(isError), text: content[0].text, changed };
}

describe('`id` and `ids` that name different messages are refused', () => {
  test.each(
    each(MARK, [
      { ids: ['m2'] },
      { ids: ['m1', 'm2'] },
      { ids: ['', 'm2'] },
      { ids: '["m1","m2"]' }, // clients that send lists as text
      { ids: ['m2'], sharedMailbox: 'team@example.com' },
    ])
  )('%s, id m1 and %j', async (action, given) => {
    const { isError, text, changed } = await update({
      action,
      id: 'm1',
      ...given,
    });
    expect(isError).toBe(true);
    expect(text).toMatch(
      new RegExp(`^${action} changes one message, \`id\`, but \`ids\` names`)
    );
    expect(text).toContain('Nothing was changed.');
    expect(text).toMatch(/Next step: .*leave `ids` out.*once per message/);
    expect(changed).toEqual([]);
    expect(signIn).not.toHaveBeenCalled();
  });

  test.each(each(FLAG, [{ ids: ['m2', 'm3'] }, { ids: ['m2'] }]))(
    '%s, id m1 and %j',
    async (action, given) => {
      const { isError, text, changed } = await update({
        action,
        id: 'm1',
        ...given,
      });
      expect(isError).toBe(true);
      expect(text).toMatch(/^`id` names a message that isn't in `ids`/);
      expect(text).toContain('Nothing was changed.');
      expect(text).toMatch(/Next step: .*every message in `ids`/);
      expect(changed).toEqual([]);
      expect(signIn).not.toHaveBeenCalled();
    }
  );
});

describe('the IDs compared are the IDs sent', () => {
  test.each(
    each(FLAG, [
      { id: 'm1', ids: [' m1 ', 'm2', ''] },
      { id: ' m2', ids: ['', 'm1', ' ', 'm2\n'] },
      { ids: [' m1', '', 'm2 '] },
    ])
  )('%s, %j', async (action, given) => {
    const { isError, changed } = await update({ action, ...given });
    expect(isError).toBe(false);
    expect(changed).toEqual(['m1', 'm2']);
  });

  test.each(
    each([...MARK, ...FLAG], [{ id: ' m1 ' }, { id: ' m1 ', ids: ['', 'm1 '] }])
  )('%s, %j', async (action, given) => {
    const { isError, changed } = await update({ action, ...given });
    expect(isError).toBe(false);
    expect(changed).toEqual(['m1']);
  });

  test.each(FLAG)(
    '%s: a failure is named by its place in the list given',
    async (action) => {
      graph.callGraphAPI.mockImplementation((_token, method, path) =>
        method === 'PATCH' && path.endsWith('m3')
          ? Promise.reject(
              Object.assign(new Error('API call failed with status 404: {}'), {
                status: 404,
              })
            )
          : Promise.resolve({ flag: { flagStatus: 'flagged' } })
      );
      const { text } = await update({ action, ids: ['m1', '', ' m3 ', 'm4'] });
      expect(text).toContain('- Message 3 (ID `m3`): 404');
    }
  );
});

describe('any other combination works', () => {
  const SAME = [
    { ids: undefined },
    { ids: null },
    { ids: [] },
    { ids: '[]' },
    { ids: [''] },
    { ids: [' '] },
    { ids: ['m1'] },
    { ids: ['m1', 'm1', ''] },
  ];
  test.each(each(MARK, SAME))('%s, id m1 and %j', async (action, given) => {
    const { isError, changed } = await update({ action, id: 'm1', ...given });
    expect(isError).toBe(false);
    expect(changed).toEqual(['m1']);
  });

  test.each(each(FLAG, SAME.slice(0, -1)))(
    '%s, id m1 and %j',
    async (action, given) => {
      const { isError, changed } = await update({ action, id: 'm1', ...given });
      expect(isError).toBe(false);
      expect(changed).toEqual(['m1']);
    }
  );

  test.each(
    each(FLAG, [
      { id: 'm2', ids: ['m1', 'm2'] },
      { id: '', ids: ['m1', 'm2'] },
      { ids: ['m1', 'm2'] },
    ])
  )('%s, %j', async (action, given) => {
    const { isError, changed } = await update({ action, ...given });
    expect(isError).toBe(false);
    expect(changed).toEqual(['m1', 'm2']);
  });

  test.each(MARK)(
    '%s, a blank id beside ids: one `id` wanted',
    async (action) => {
      const { isError, text } = await update({ action, id: ' ', ids: ['m2'] });
      expect(isError).toBe(true);
      expect(text).toContain('takes one message `id`, not `ids`');
    }
  );

  test.each(
    each([...MARK, ...FLAG], [{}, { ids: [] }, { id: ' ', ids: [''] }])
  )('%s, %j: no message given', async (action, given) => {
    const { isError, text } = await update({ action, ...given });
    expect(isError).toBe(true);
    expect(text).toMatch(/Next step: /);
    expect(signIn).not.toHaveBeenCalled();
  });
});
