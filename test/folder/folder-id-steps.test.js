/**
 * Fifth live pass P4 (#416): when Graph answers 404 or 400 for a folder ID,
 * the next step names the parameter that carried the ID and says to run
 * `folders` action=list for current IDs. It used to name no parameter ("look
 * up a current ID with the matching list or search tool"), or give the
 * generic 400 step.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  callGraphAPI,
  callGraphAPIPaginated,
} = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);
const run = (name, args) =>
  call({ method: 'tools/call', params: { name, arguments: args }, id: 1 });

const FOLDER_ID = `AAMkAGI2${'Tg'.repeat(40)}AAA=`;
const BODY = 'secret body text';
const graphError = (status, code) =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
    ),
    { status, graphCode: code }
  );
const NOT_FOUND = () => graphError(404, 'ErrorItemNotFound');
const MALFORMED = () => graphError(400, 'ErrorInvalidIdMalformed');

/** Every request that names the folder ID fails with `make()`. */
function failFolder(make) {
  const answer = (endpoint) => {
    if (String(endpoint).includes(FOLDER_ID)) return Promise.reject(make());
    if (/\/move$/.test(endpoint)) return Promise.resolve({ id: 'new' });
    return Promise.resolve({ value: [] });
  };
  callGraphAPI.mockImplementation((_t, _m, endpoint) => answer(endpoint));
  callGraphAPIPaginated.mockImplementation((_t, _m, endpoint) =>
    answer(endpoint)
  );
}

let outputDir;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-folder-id-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

const CASES = [
  ['search-emails folder', 'search-emails', { folder: FOLDER_ID }, 'folder'],
  [
    'search-emails folder, with a term',
    'search-emails',
    { folder: FOLDER_ID, subject: 'invoice' },
    'folder',
  ],
  [
    'search-emails groupByConversation',
    'search-emails',
    { folder: FOLDER_ID, groupByConversation: true },
    'folder',
  ],
  [
    'search-emails deltaMode',
    'search-emails',
    { folder: FOLDER_ID, deltaMode: true },
    'folder',
  ],
  [
    'export searchQuery.folder',
    'export',
    {
      target: 'messages',
      searchQuery: { folder: FOLDER_ID, from: 'uber.com' },
      format: 'json',
    },
    'searchQuery.folder',
  ],
  [
    'folders stats',
    'folders',
    { action: 'stats', folderId: FOLDER_ID },
    'folderId',
  ],
  [
    'folders create',
    'folders',
    { action: 'create', name: 'New', parentFolderId: FOLDER_ID },
    'parentFolderId',
  ],
  [
    'folders delete (dry run)',
    'folders',
    { action: 'delete', folderId: FOLDER_ID, dryRun: true },
    'folderId',
  ],
  [
    'folders move',
    'folders',
    { action: 'move', emailIds: 'AAMk1', targetFolderId: FOLDER_ID },
    'targetFolderId',
  ],
];

describe.each([
  ['404 ErrorItemNotFound', NOT_FOUND],
  ['400 ErrorInvalidIdMalformed', MALFORMED],
])('a %s on a folder ID (P4)', (label, make) => {
  test.each(CASES)('%s names its parameter', async (_n, tool, args, param) => {
    failFolder(make);
    const withDir = tool === 'export' ? { ...args, outputDir } : { ...args };
    const result = await run(tool, withDir);
    const text = result.content[0].text;

    expect(result.isError).toBe(true);
    expect(text).toContain(label);
    expect(text).toMatch(/\n\nNext step: /);
    const step = text.slice(text.indexOf('Next step: '));
    expect(step).toContain('`folders` action=list');
    expect(step).toContain(`\`${param}\``);
    expect(step).not.toContain('matching list or search tool');
    expect(step).not.toContain('often temporary');
    expect(JSON.stringify(result)).not.toContain(BODY);
  });
});
