/** Attachment lists can stop while a batch keeps saving messages (#562). */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setImmediate: later } = require('timers/promises');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { msg } = require('../helpers/fake-graph');

const call = createRequestHandler(TOOLS);
const ids = Array.from({ length: 12 }, (_, i) => `m${i + 1}`);
const refused = (status) =>
  Object.assign(new Error('private response body'), {
    status,
    retryAfter: 120,
  });
let outputDir;
let listed;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-562-'));
  listed = [];
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

async function run(
  format,
  { failures = {}, bare = [], slow = [], slowMessage, stopAt, cancel }
) {
  graph.callGraphAPIRaw.mockImplementation((_token, id) =>
    Promise.resolve(Buffer.from(`Subject: ${id}\r\n\r\n`))
  );
  graph.callGraphAPI.mockImplementation(async (_token, _method, endpoint) => {
    const [, , id, list] = endpoint.split('/');
    if (!list) {
      if (id === slowMessage) await later();
      if (id === stopAt) throw refused(401);
      return msg({ id, subject: id, att: !bare.includes(id) });
    }
    listed.push(id);
    cancel?.abort();
    if (slow.includes(id)) await later();
    if (failures[id]) throw refused(failures[id]);
    const file = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: `${id}.txt`,
      contentBytes: Buffer.from(id).toString('base64'),
    };
    return { value: [file] };
  });
  const args = {
    target: 'messages',
    emailIds: ids,
    format,
    outputDir,
    includeAttachments: true,
  };
  const result = await call(
    {
      method: 'tools/call',
      id: 1,
      params: { name: 'export', arguments: args },
    },
    { signal: cancel?.signal }
  );
  if (cancel) return result;
  expect(result.isError).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('private response body');
  return { text: result.content[0].text, meta: result._meta };
}

test.each([
  ['markdown', 429, '120 seconds'],
  ['json', 401, 'Sign in with the `auth`'],
])('%s keeps all messages after a %i', async (format, status, step) => {
  const failures = Object.fromEntries(ids.map((id) => [id, status]));
  const { text, meta } = await run(format, { failures });

  expect(meta).toMatchObject({
    successful: 12,
    failed: 0,
    attachmentsSaved: 0,
  });
  expect(meta.manifest.map((m) => m.emailId)).toEqual(ids);
  expect(fs.readdirSync(outputDir)).toHaveLength(12);
  expect(listed.length).toBeLessThanOrEqual(4);
  expect(meta.attachmentErrors.map((e) => e.emailId)).toEqual(listed);
  const missed = ids.filter((id) => !listed.includes(id));
  expect(meta.attachmentsNotTried).toEqual(missed);
  expect(text).toContain('## Batch Export Stopped Early');
  expect(text).toContain(
    `attachments of ${missed.length} message(s) were not tried`
  );
  expect(text).toContain(missed.map((id) => `> - ID \`${id}\``).join('\n'));
  expect(text).toContain(step);
});

test('a later list already on its way is not among the missing IDs', async () => {
  const { text, meta } = await run('json', {
    failures: { m1: 429, m4: 404 },
    slowMessage: 'm2',
    slow: ['m3', 'm4'],
  });
  const missed = ['m2', ...ids.slice(4)];
  expect(meta.attachmentsNotTried).toEqual(missed);
  expect(meta.attachmentsSaved).toBe(1);
  expect(meta.attachmentErrors.map((e) => e.emailId)).toEqual(['m1', 'm4']);
  expect(text).not.toContain('from ID');
  expect(text.match(/^> - ID `[^\n]+`$/gm)).toEqual(
    missed.map((id) => `> - ID \`${id}\``)
  );
});

test('cancelling the first list starts no more lists or files', async () => {
  const result = await run('json', { cancel: new AbortController() });
  expect(result.content[0].text).toMatch(/cancelled/);
  expect(listed).toEqual(['m1']);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('eml saves lists already on their way and skips only messages with files', async () => {
  const { meta } = await run('eml', {
    failures: { m2: 429 },
    slow: ['m1', 'm3', 'm4'],
    bare: ['m6', 'm9'],
  });
  expect(listed).toEqual(ids.slice(0, 4));
  expect(meta).toMatchObject({
    successful: 12,
    attachmentsSaved: 3,
    attachmentErrors: [{ emailId: 'm2' }],
    attachmentsNotTried: ['m5', 'm7', 'm8', 'm10', 'm11', 'm12'],
  });
  const files = fs.readdirSync(outputDir).filter((f) => f.endsWith('.txt'));
  expect(
    files.map((f) => fs.readFileSync(path.join(outputDir, f), 'utf8')).sort()
  ).toEqual(['m1', 'm3', 'm4']);
});

test('two outages in a row count only messages with attachments', async () => {
  const { meta } = await run('json', {
    failures: { m1: 403, m3: 503 },
    bare: ['m2', 'm4'],
  });
  expect(listed).toEqual(['m1', 'm3']);
  expect(meta.successful).toBe(12);
  expect(meta.attachmentErrors.map((e) => e.emailId)).toEqual(listed);
  expect(meta.attachmentsNotTried).toEqual(ids.slice(4));
});

test('a successful list between outages breaks the run even if it arrives last', async () => {
  const { text, meta } = await run('json', {
    failures: { m1: 503, m3: 503 },
    slow: ['m2'],
  });
  expect(listed).toEqual(ids);
  expect(meta.attachmentsSaved).toBe(10);
  expect(meta).not.toHaveProperty('attachmentsNotTried');
  expect(text).toContain('Batch Export Complete');
});

test('messages that fail or are never exported are counted only once', async () => {
  const { meta } = await run('json', {
    failures: { m1: 429 },
    stopAt: 'm7',
  });
  expect(meta).toMatchObject({
    successful: 6,
    failures: [{ emailId: 'm7' }],
    notTried: ids.slice(7),
    attachmentsNotTried: ['m5', 'm6'],
  });
});
