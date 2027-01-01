/** Shared mailbox previews, page size and partial folder reads (#587). */
const config = require('../../config');
const mockData = require('../../utils/mock-data');
const { tokenStorage } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();
const dispatch = createRequestHandler(TOOLS);
const list = (args) =>
  dispatch({
    method: 'tools/call',
    params: {
      name: 'access-shared-mailbox',
      arguments: { sharedMailbox: 'team@example.com', ...args },
    },
  });

const folder = { id: 'p', displayName: 'Parent', childFolderCount: 1 };
const receivedDateTime = '2026-03-01T22:30:00Z';
const bodyPreview = 'Hi\u200b |\r\n```<img src=x>';
let graph;
let messages;
const query = () => graph.mock.calls.at(-1)[3];

beforeEach(() => {
  jest.replaceProperty(config, 'USE_TEST_MODE', true);
  jest.replaceProperty(config, 'DEFAULT_TIMEZONE', 'Australia/Melbourne');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('t');
  messages = [{ id: 'one', receivedDateTime, bodyPreview }, { id: 'two' }];
  graph = jest
    .spyOn(mockData, 'simulateGraphAPIResponse')
    .mockImplementation((_method, path) =>
      path.endsWith('/messages') ? { value: messages } : folder
    );
});
afterEach(() => jest.restoreAllMocks());

test.each(['standard', 'full'])(
  '%s requests just the fields it uses',
  async (outputVerbosity) => {
    await list({ outputVerbosity });
    expect(query().$select.split(',').sort()).toEqual([
      'bodyPreview',
      'from',
      'hasAttachments',
      'id',
      'isRead',
      'receivedDateTime',
      'subject',
    ]);
  }
);

test.each(['standard', 'full'])(
  '%s keeps previews inside their rows',
  async (outputVerbosity) => {
    const { content, _meta } = await list({ outputVerbosity });
    const text = content[0].text;
    expect(text).toContain('2 Mar 2026, 9:30 am GMT+11:00');
    expect(text).toMatch(/^\| 1 .*Hi \\\| &#96;&#96;&#96;&lt;img src=x> \|$/m);
    expect(text).toMatch(/^\| 2 .*Unknown \| N \| {2}\|$/m);
    expect(text).not.toMatch(/undefined|<img|\u200b/);
    expect(_meta.messages[0]).toMatchObject({ bodyPreview, receivedDateTime });
  }
);

test.each([
  ['standard', 80],
  ['full', config.DEFAULT_LIMITS.bodyPreviewLength],
])(
  '%s cuts before a split character and repairs a lone surrogate',
  async (outputVerbosity, limit) => {
    const prefix = 'x'.repeat(limit - 4);
    messages[0].bodyPreview = `${prefix}😄long`;
    messages[1].bodyPreview = `${prefix}\ud800long`;
    const { content, _meta } = await list({ outputVerbosity });
    expect(content[0].text).toContain(`${prefix}... |`);
    expect(content[0].text).toContain(`${prefix}\ufffd... |`);
    expect(_meta.messages[0].bodyPreview).toBe(messages[0].bodyPreview);
  }
);

test('minimal omits previews and keeps the date needed for paging', async () => {
  const { content, _meta } = await list({ outputVerbosity: 'minimal' });
  expect(query().$select.split(',').sort()).toEqual([
    'from',
    'id',
    'receivedDateTime',
    'subject',
  ]);
  expect(content[0].text).not.toContain('Hi');
  expect(_meta.messages[0]).not.toHaveProperty('bodyPreview');
});

test.each([-1, 0, 0.5, 1.5])(
  'count %s is refused before sign-in',
  async (count) => {
    const result = await list({ count });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/count.*(integer|whole number)/);
    expect(result.content[0].text).toContain('Next step:');
    expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
    expect(graph).not.toHaveBeenCalled();
  }
);

test('large count is capped with a note', async () => {
  const result = await list({ count: 51 });
  expect(query().$top).toBe('50');
  expect(result.content[0].text).toMatch(/count.*51.*50/);
});

test('listFolders ignores a good count and gives the wait after a partial listing', async () => {
  graph.mockReturnValueOnce({ value: [folder] }).mockImplementationOnce(() => {
    throw Object.assign(new Error('private response'), {
      status: 429,
      retryAfter: 120,
    });
  });
  const result = await list({ listFolders: true, count: 51 });
  expect(result._meta.partial).toBe(true);
  expect(result.content[0].text).not.toContain('over the maximum');
  expect(result.content[0].text).toMatch(
    /- Parent[^]*Partial listing[^]*Next step: .*wait 120 seconds/
  );
  expect(result.content[0].text).not.toContain('private response');
});
