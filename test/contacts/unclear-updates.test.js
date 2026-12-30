/**
 * #533: Graph can save a contact update and still answer with a server error.
 * The client's own retry then carries the old version, gets a 412, and the
 * result said the request was refused as sent. Through the real Graph client.
 */
const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { startGraphStub, json } = require('../helpers/graph-stub');

const dispatch = createRequestHandler(TOOLS);

const CONTACT = {
  '@odata.etag': 'W/"v1"',
  id: 'c1',
  displayName: 'Acme',
  givenName: 'Acme',
  surname: null,
  emailAddresses: [
    { name: 'Work', address: 'jane@example.invalid' },
    { name: 'Home', address: 'home@example.invalid' },
  ],
};
const UNCLEAR =
  /Next step: The contact may have been changed.*manage-contact action=get.*repeat the update only if the change is missing/;

/** Update c1 while Graph gives `answers`, in turn, to the writes. */
async function update(fields, answers, onRead = [200, CONTACT]) {
  const left = [...answers];
  const graph = await startGraphStub((req, res) => {
    if (req.method === 'GET') return json(res, onRead[1], onRead[0]);
    const answer = left.shift();
    if (!answer) return undefined; // no answer at all
    const [status, code] = answer;
    const error = { code, message: 'SECRET' };
    return json(res, { error }, status, { 'retry-after': '1' });
  });
  try {
    const result = await dispatch({
      method: 'tools/call',
      params: {
        name: 'manage-contact',
        arguments: { action: 'update', id: 'c1', ...fields },
      },
    });
    return { ...result, text: result.content[0].text, graph };
  } finally {
    await graph.stop();
  }
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

const BUSY_THEN_STALE = [
  [503, 'Busy'],
  [412, 'Conflict'],
];

describe('an update that may have been saved says so', () => {
  test.each([
    ['companyName alone', { companyName: 'B' }],
    ['the only name cleared', { firstName: '' }],
    ['email alone', { email: 'new@example.invalid' }],
    ['both', { companyName: 'B', email: 'new@example.invalid' }],
  ])('%s: a 412 after a 503', async (_label, fields) => {
    const { isError, text, graph } = await update(fields, BUSY_THEN_STALE);

    expect(graph.seen('PATCH')).toHaveLength(2);
    expect(graph.seen('PATCH')[1].headers['if-match']).toBe('W/"v1"');
    expect(isError).toBe(true);
    expect(text).toContain('Error updating contact (412 Conflict).');
    expect(text).toMatch(UNCLEAR);
    expect(text).not.toMatch(
      /nothing was changed|refused|check the IDs|SECRET/i
    );
  });

  test.each([
    ['a 500', [[500, 'Boom']], '500 Boom'],
    [
      'a 404 after a 504',
      [
        [504, 'Slow'],
        [404, 'Gone'],
      ],
      '404 Gone',
    ],
    ['no answer', [null], 'ETIMEDOUT'],
  ])('%s, for a field that needs no read', async (_label, answers, label) => {
    const { REQUEST_TIMEOUT_MS } = config;
    if (answers.includes(null)) config.REQUEST_TIMEOUT_MS = 100;
    try {
      const { text } = await update({ jobTitle: 'Chef' }, answers);
      expect(text).toContain(`Error updating contact (${label}).`);
      expect(text).toMatch(UNCLEAR);
    } finally {
      config.REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
    }
  });
});

describe('an update that changed nothing does not', () => {
  test('a plain 412: a newer edit', async () => {
    const { text } = await update({ companyName: 'B' }, [[412, 'Conflict']]);
    expect(text).toMatch(/^Contact not updated: it was changed somewhere else/);
    expect(text).not.toMatch(/may have been/);
  });

  test('a plain 404: a stale ID', async () => {
    const { text } = await update({ jobTitle: 'Chef' }, [[404, 'Gone']]);
    expect(text).toMatch(/Take a current contact ID/);
    expect(text).not.toMatch(/may have been/);
  });

  test('the read before it failed', async () => {
    const { text, graph } = await update({ companyName: 'B' }, [], [500, {}]);
    expect(graph.seen('PATCH')).toHaveLength(0);
    expect(text).toMatch(/^Nothing was changed/);
    expect(text).not.toMatch(/may have been/);
  });

  test('the sign-in could not be renewed', async () => {
    tokenStorage.getValidAccessToken.mockRejectedValue(
      Object.assign(new Error('network'), { code: 'ECONNRESET' })
    );
    const { text } = await update({ jobTitle: 'Chef' }, []);
    expect(text).not.toMatch(/may have been/);
  });
});
