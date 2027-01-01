/**
 * A batch export to CSV with `includeAttachments` (#532): it used to report
 * success without saving, or mentioning, any attachment, and downloaded every
 * body although the CSV has none. The stub gives only the fields `$select`
 * asks for, as Graph does.
 */
jest.setTimeout(30_000);

jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox('read');
const call = createRequestHandler(TOOLS);

const BODY = 'SECRET RESPONSE BODY';
const COLUMNS =
  'id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,importance,hasAttachments';

const file = (name) => ({
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: `att-${name}`,
  name,
  contentBytes: Buffer.from(`content of ${name}`).toString('base64'),
});
const ITEM = {
  '@odata.type': '#microsoft.graph.itemAttachment',
  id: 'att-item',
  name: 'Forwarded message',
};
const LINK = {
  '@odata.type': '#microsoft.graph.referenceAttachment',
  id: 'att-link',
  name: 'Budget.xlsx',
};
const graphError = (status, code, extra = {}) =>
  Object.assign(
    status === 401
      ? new Error('UNAUTHORIZED')
      : new Error(
          `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
        ),
    { status, graphCode: code, ...extra }
  );

let outputDir;
let requests;
let mostAtOnce;

/**
 * Messages m1, m2, …, one per entry: a list of attachments, null for none, an
 * error for the attachment request, or `{ message: error }` when the message
 * itself can't be read. The first ones answer last.
 */
function mailbox(entries) {
  let running = 0;
  graph.callGraphAPI.mockImplementation(
    async (_token, _method, endpoint, _data, query) => {
      requests.push({ endpoint, select: query?.$select });
      mostAtOnce = Math.max(mostAtOnce, ++running);
      const [, number, list] = /messages\/m(\d+)(\/attachments)?$/.exec(
        endpoint
      );
      const entry = entries[number - 1];
      await new Promise((resolve) => {
        setTimeout(resolve, number % 4 === 1 ? 20 : 1);
      });
      running--;
      if (list) {
        if (entry instanceof Error) throw entry;
        return { value: entry };
      }
      if (entry?.message && !(entry instanceof Error)) throw entry.message;
      const message = {
        id: `m${number}`,
        subject: `Subject ${number}`,
        from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
        toRecipients: [],
        ccRecipients: [],
        receivedDateTime: '2026-09-01T00:00:00Z',
        isRead: true,
        importance: 'normal',
        hasAttachments: entry !== null,
        body: { contentType: 'text', content: BODY },
        bodyPreview: BODY,
      };
      return Object.fromEntries(
        query.$select.split(',').map((field) => [field, message[field]])
      );
    }
  );
}

const ids = (count) => Array.from({ length: count }, (_, i) => `m${i + 1}`);

async function run(count, args = {}, signal = undefined) {
  const params = {
    name: 'export',
    arguments: {
      target: 'messages',
      format: 'csv',
      emailIds: ids(count),
      includeAttachments: true,
      outputDir,
      ...args,
    },
  };
  const result = await call(
    { method: 'tools/call', params, id: 1 },
    { signal }
  );
  return { ...result, text: result.content[0].text };
}

const attachmentRequests = () =>
  requests
    .map(({ endpoint }) => endpoint)
    .filter((endpoint) => endpoint.endsWith('/attachments'));
const csvFiles = () =>
  fs.readdirSync(outputDir).filter((name) => name.endsWith('.csv'));
const rowsOf = () =>
  fs
    .readFileSync(path.join(outputDir, csvFiles()[0]), 'utf8')
    .split('\n')
    .slice(1)
    .map((row) => row.split(',')[0]);

beforeEach(() => {
  requests = [];
  mostAtOnce = 0;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  graph.callGraphAPI.mockReset();
  outputDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'oa-532-'))
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

test('saves the files beside the CSV, numbered by row, and reports them', async () => {
  mailbox([
    [file('invoice.pdf'), file('invoice.pdf')],
    null,
    [file('invoice.pdf'), file('../evil.sh')],
  ]);

  const { isError, text, _meta } = await run(3);

  expect(isError).toBeUndefined();
  const [csv] = csvFiles();
  const folder = path.join(outputDir, `${path.parse(csv).name}_attachments`);
  expect(fs.readdirSync(outputDir).sort()).toEqual(
    [csv, path.basename(folder)].sort()
  );
  expect(fs.readdirSync(folder).sort()).toEqual([
    '1_invoice-1.pdf',
    '1_invoice.pdf',
    '3_evil.sh',
    '3_invoice.pdf',
  ]);
  expect(fs.readFileSync(path.join(folder, '3_evil.sh'), 'utf8')).toBe(
    'content of ../evil.sh'
  );
  expect(attachmentRequests()).toEqual([
    'me/messages/m1/attachments',
    'me/messages/m3/attachments',
  ]);
  expect(text).toContain('| Attachments Saved | 4 |');
  expect(text).toContain(folder);
  expect(_meta).toMatchObject({
    successful: 3,
    failed: 0,
    attachmentsSaved: 4,
    attachmentsFolder: folder,
  });
});

test.each([[true], [false]])(
  'asks only for the columns, includeAttachments: %s',
  async (includeAttachments) => {
    mailbox([[file('a.pdf')], null]);
    const { text, _meta } = await run(2, { includeAttachments });

    expect(requests.filter((r) => r.select).map((r) => r.select)).toEqual([
      COLUMNS,
      COLUMNS,
    ]);
    expect(rowsOf()).toEqual(['m1', 'm2']);
    if (includeAttachments) return;
    expect(attachmentRequests()).toEqual([]);
    expect(text).not.toMatch(/attachment/i);
    expect(_meta).not.toHaveProperty('attachmentsSaved');
  }
);

test('a row number follows the CSV when a message could not be read', async () => {
  mailbox([
    { message: graphError(404, 'ErrorItemNotFound') },
    null,
    [file('a.pdf')],
  ]);
  const { _meta } = await run(3);

  expect(rowsOf()).toEqual(['m2', 'm3']);
  expect(fs.readdirSync(_meta.attachmentsFolder)).toEqual(['2_a.pdf']);
  expect(_meta).toMatchObject({ successful: 2, failed: 1 });
});

test('forwarded items and cloud links are reported, with no empty folder', async () => {
  mailbox([[ITEM, LINK]]);
  const { text, _meta } = await run(1);

  expect(fs.readdirSync(outputDir)).toEqual(csvFiles());
  expect(text).toContain('| Attachments Saved | 0 |');
  expect(text).toContain("2 attachment(s) were not saved because they aren't");
  expect(_meta.attachmentsSkipped).toEqual([
    { emailId: 'm1', name: 'Forwarded message' },
    { emailId: 'm1', name: 'Budget.xlsx' },
  ]);
  expect(_meta).not.toHaveProperty('attachmentsFolder');
});

test('a list Graph refuses, and a file it sends empty-handed, are reported', async () => {
  const empty = { ...file('lost.pdf'), contentBytes: undefined };
  mailbox([
    [file('a.pdf')],
    graphError(404, 'ErrorItemNotFound'),
    [file('b.pdf'), empty],
    [file('c.pdf')],
  ]);
  const { isError, text, _meta } = await run(4);

  expect(isError).toBeUndefined();
  expect(fs.readdirSync(_meta.attachmentsFolder)).toEqual([
    '1_a.pdf',
    '3_b.pdf',
    '4_c.pdf',
  ]);
  expect(text).toContain('For 2 message(s), some or all attachments');
  expect(text).toContain('- ID `m2`: 404 ErrorItemNotFound');
  expect(text).toContain('Next step');
  expect(text).not.toContain(BODY);
  expect(_meta.attachmentErrors).toEqual([
    { emailId: 'm2', error: '404 ErrorItemNotFound' },
    { emailId: 'm3', error: expect.stringContaining('lost.pdf') },
  ]);
});

test.each([
  ['a throttle', { 3: graphError(429, 'X', { retryAfterMs: 120000 }) }, 3],
  ['a refused sign-in', { 3: graphError(401) }, 3],
  ['an outage', { 3: graphError(503, 'X'), 4: graphError(503, 'X') }, 4],
])('%s ends the attachments, not the CSV', async (_, failures, last) => {
  mailbox(
    Array.from({ length: 12 }, (__, i) => failures[i + 1] || [file('a.pdf')])
  );
  const { isError, text, _meta } = await run(12);

  expect(isError).toBeUndefined();
  expect(rowsOf()).toHaveLength(12);
  expect(fs.readdirSync(_meta.attachmentsFolder)).toEqual([
    '1_a.pdf',
    '2_a.pdf',
  ]);
  // Only those already on their way were asked for as well.
  expect(attachmentRequests().length).toBeLessThanOrEqual(last + 3);
  expect(_meta).toMatchObject({ successful: 12, attachmentsSaved: 2 });
  expect(_meta.attachmentsNotTried).toEqual(ids(12).slice(last));
  expect(text).toContain('Stopped Early');
  expect(text).toContain(
    `attachments of ${12 - last} message(s) were not tried`
  );
  expect(text).toContain(
    ids(12)
      .slice(last)
      .map((id) => `> - ID \`${id}\``)
      .join('\n')
  );
  expect(text).toContain('Next step');
});

test('only the first ten untried IDs are listed, with the rest in metadata', async () => {
  mailbox([
    graphError(429),
    ...Array.from({ length: 12 }, () => [file('a.pdf')]),
  ]);
  const { text, _meta } = await run(13);
  expect(_meta.attachmentsNotTried).toEqual(ids(13).slice(1));
  expect(text.match(/^> - ID `[^\n]+`$/gm)).toEqual(
    ids(13)
      .slice(1, 11)
      .map((id) => `> - ID \`${id}\``)
  );
  expect(text).toContain('> - ... and 2 more');
});

test('messages that had to stop: no attachment request at all', async () => {
  mailbox([[file('a.pdf')], { message: graphError(429, 'X') }, null, null]);
  const { text, _meta } = await run(4);

  expect(rowsOf()).toEqual(['m1']);
  expect(attachmentRequests()).toEqual([]);
  expect(_meta.attachmentsNotTried).toEqual(['m1']);
  expect(text).toContain('were not tried');
});

test('at most four requests at once, and files in row order', async () => {
  mailbox(Array.from({ length: 10 }, (_, i) => [file(`f${i + 1}.pdf`)]));
  const order = [];
  const open = fs.openSync;
  jest.spyOn(fs, 'openSync').mockImplementation((target, ...rest) => {
    order.push(path.basename(String(target)));
    return open(target, ...rest);
  });
  await run(10);

  expect(mostAtOnce).toBe(4);
  expect(requests).toHaveLength(20);
  expect(order.filter((name) => /^\d+_f/.test(name))).toEqual(
    ids(10).map((_, i) => `${i + 1}_f${i + 1}.pdf`)
  );
});

test('attachments that cannot be written: the CSV stands, no empty folder', async () => {
  mailbox([[file('a.pdf')], [file('b.pdf')], [file('c.pdf')]]);
  const write = fs.writeFileSync;
  let writes = 0;
  jest.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
    if (writes++ === 0) return write(...args);
    throw Object.assign(new Error('ENOSPC: /secret'), { code: 'ENOSPC' });
  });
  const { isError, text, _meta } = await run(3);

  expect(isError).toBeUndefined();
  expect(fs.readdirSync(outputDir)).toEqual(csvFiles());
  expect(text).toContain('ENOSPC');
  expect(text).not.toContain('/secret');
  expect(_meta.attachmentsNotTried).toEqual(['m3']);
});

test('no message read: an error, and no attachment request', async () => {
  mailbox([{ message: graphError(404, 'ErrorItemNotFound') }]);
  expect((await run(1)).isError).toBe(true);
  expect(attachmentRequests()).toEqual([]);
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

test('a cancelled call asks for and writes nothing more', async () => {
  mailbox([[file('a.pdf')], [file('b.pdf')]]);
  const controller = new AbortController();
  const answer = graph.callGraphAPI.getMockImplementation();
  graph.callGraphAPI.mockImplementation((...args) => {
    if (args[2].endsWith('/attachments')) controller.abort();
    return answer(...args);
  });
  await run(2, {}, controller.signal);
  expect(fs.readdirSync(outputDir)).toEqual(csvFiles());
});

test('a shared mailbox: every request goes to it', async () => {
  mailbox([[file('a.pdf')]]);
  await run(1, { sharedMailbox: 'team@example.com' });
  expect(requests.map((r) => r.endpoint)).toEqual([
    'users/team@example.com/messages/m1',
    'users/team@example.com/messages/m1/attachments',
  ]);
});

test('single and conversation CSV exports ask only for the columns too', async () => {
  mailbox([null]);
  const message = await run(0, {
    target: 'message',
    id: 'm1',
    emailIds: undefined,
  });
  expect(message.isError).toBeUndefined();
  graph.callGraphAPI.mockImplementation((_t, _m, endpoint, _d, query) => {
    requests.push({ endpoint, select: query.$select });
    return Promise.resolve({ value: [{ id: 'm1', subject: 'x' }] });
  });
  await run(0, {
    target: 'conversation',
    conversationId: 'c1',
    emailIds: undefined,
  });
  expect(requests.map((r) => r.select)).toEqual([COLUMNS, COLUMNS]);
});
