/**
 * What `draft` action=send says about the draft's ID (#574), through the
 * dispatcher and the real Graph client. The stand-in Graph answers as the
 * real one does: only the fields in $select, and an immutable ID only when
 * the request prefers one.
 */
jest.mock('../../auth', () => ({
  ...jest.requireActual('../../auth'),
  ensureAuthenticated: jest.fn().mockResolvedValue('test-token'),
}));

const config = require('../../config');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { startGraphStub, json } = require('../helpers/graph-stub');

const SHARED = 'team@contoso.com';
const SAVED_ID = 'saved-earlier';
const IMMUTABLE_ID = 'immutable-form';

let graph;
let returnsId;
let saved;

beforeEach(async () => {
  saved = {
    immutable: config.USE_IMMUTABLE_IDS,
    mode: config.SHARED_MAILBOX_MODE,
  };
  config.SHARED_MAILBOX_MODE = 'send';
  returnsId = true;
  jest.spyOn(console, 'error').mockImplementation();
  graph = await startGraphStub((req, res) => {
    if (req.method === 'POST') {
      res.writeHead(202);
      res.end();
      return;
    }
    const immutable = /IdType="ImmutableId"/.test(req.headers.prefer || '');
    const message = {
      ...(returnsId && { id: immutable ? IMMUTABLE_ID : SAVED_ID }),
      isDraft: true,
      subject: 'Hello',
      ...(req.path.startsWith('users/') && {
        from: { emailAddress: { address: SHARED } },
      }),
    };
    const fields = req.query.get('$select').split(',');
    json(
      res,
      Object.fromEntries(
        Object.entries(message).filter(([name]) => fields.includes(name))
      )
    );
  });
});

afterEach(async () => {
  await graph.stop();
  console.error.mockRestore();
  config.USE_IMMUTABLE_IDS = saved.immutable;
  config.SHARED_MAILBOX_MODE = saved.mode;
});

async function noteAfterSend(extra) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: {
      name: 'draft',
      arguments: { action: 'send', id: SAVED_ID, ...extra },
    },
    id: 1,
  });
  expect(result.isError).toBeUndefined();
  expect(graph.seen('POST', '/send')).toHaveLength(1);
  return result.content[0].text.split('**Note**: ')[1];
}

describe.each([
  ['your own mailbox', {}, 'Sent Items'],
  [
    'a shared mailbox',
    { sharedMailbox: SHARED },
    `the Sent Items of ${SHARED}`,
  ],
])('the note after a draft is sent from %s', (_name, extra, sentItems) => {
  test('says the ID stopped working when immutable IDs are off', async () => {
    config.USE_IMMUTABLE_IDS = false;
    expect(await noteAfterSend(extra)).toBe(
      `The draft ID \`${SAVED_ID}\` is no longer valid — the message has been moved to ${sentItems} with a new ID.`
    );
  });

  test('gives the immutable ID Graph returned, not the one passed', async () => {
    config.USE_IMMUTABLE_IDS = true;
    const note = await noteAfterSend(extra);
    expect(note).toContain(
      `\`${IMMUTABLE_ID}\` should find the message in ${sentItems} once`
    );
    expect(note).not.toContain(SAVED_ID);
  });

  test('promises nothing for the ID passed when Graph returned none', async () => {
    config.USE_IMMUTABLE_IDS = true;
    returnsId = false;
    const note = await noteAfterSend(extra);
    expect(note).not.toContain('should find');
    expect(note).toContain(`\`${SAVED_ID}\` may no longer work`);
    expect(note).toContain(`look for the message in ${sentItems}`);
  });
});
