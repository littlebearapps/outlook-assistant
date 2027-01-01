// #458: a repeated ID is exported and counted once, results keep the order
// the IDs were given in, and sizes are bytes, not characters.
jest.setTimeout(30_000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  handleBatchExportEmails,
  handleExportEmail,
} = require('../../email/export');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const message = (id) => ({
  id,
  subject: `Subject ${id}`,
  receivedDateTime: '2026-09-01T00:00:00Z',
  from: { emailAddress: { name: 'Zoë', address: 'a@example.com' } },
  body: { contentType: 'text', content: 'Grüße, 日本 🎉' },
});
const idOf = (endpoint) => endpoint.split('/').pop();

let tmpDir;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  callGraphAPI.mockImplementation((_token, _method, endpoint) =>
    Promise.resolve(message(idOf(endpoint)))
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-counts-'));
});

afterEach(() => {
  console.error.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('repeated emailIds', () => {
  const emailIds = ['id-1', 'id-2', 'id-1', 'id-1', 'id-3', 'id-2'];
  const NOTE = '3 repeated IDs in `emailIds` were counted once.';

  test.each(['json', 'markdown', 'csv'])(
    '%s: exported once',
    async (format) => {
      const result = await handleBatchExportEmails({
        emailIds,
        format,
        outputDir: tmpDir,
      });
      expect(result._meta).toMatchObject({
        total: 3,
        successful: 3,
        failed: 0,
      });
      expect(callGraphAPI).toHaveBeenCalledTimes(3);
      expect(fs.readdirSync(tmpDir)).toHaveLength(format === 'csv' ? 1 : 3);
      expect(result.content[0].text).toContain(NOTE);
    }
  );

  test('they do not use up the 100-message limit', async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => `id-${i}`);
    const result = await handleBatchExportEmails({
      emailIds: ['id-0', ...hundred],
      format: 'json',
      outputDir: tmpDir,
    });
    expect(result._meta.total).toBe(100);
    const text = result.content[0].text;
    expect(text).toContain('1 repeated ID in `emailIds` was counted once.');
    expect(text).not.toContain('limit 100 per call');
  });

  test('a repeated ID that failed is not said to be exported', async () => {
    callGraphAPI.mockImplementation((_token, _method, endpoint) =>
      idOf(endpoint) === 'id-1'
        ? Promise.reject(new Error('API call failed with status 404: gone'))
        : Promise.resolve(message(idOf(endpoint)))
    );
    const result = await handleBatchExportEmails({
      emailIds: ['id-1', 'id-1', 'id-2'],
      format: 'json',
      outputDir: tmpDir,
    });
    expect(result._meta).toMatchObject({ total: 2, successful: 1, failed: 1 });
    const text = result.content[0].text;
    expect(text).toContain('1 repeated ID in `emailIds` was counted once.');
    expect(text).not.toContain('exported once');
  });

  test('nor is one beyond the first 100', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    const result = await handleBatchExportEmails({
      emailIds: [...ids, 'id-100'],
      format: 'json',
      outputDir: tmpDir,
    });
    const text = result.content[0].text;
    expect(text).toContain(
      'This call covered the first 100 of 101 requested messages'
    );
    expect(text).toContain('1 repeated ID in `emailIds` was counted once.');
    expect(text).not.toContain('exported once');
  });

  test('all failing: the error counts each message once', async () => {
    callGraphAPI.mockRejectedValue(
      new Error('API call failed with status 404: not found')
    );
    const result = await handleBatchExportEmails({
      emailIds: ['id-1', 'id-1'],
      format: 'json',
      outputDir: tmpDir,
    });
    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({ total: 1, failed: 1 });
    expect(result.content[0].text).not.toMatch(/remaining|requested messages/);
  });

  test('no note without a repeated ID', async () => {
    const result = await handleBatchExportEmails({
      emailIds: ['id-1', 'id-2'],
      format: 'json',
      outputDir: tmpDir,
    });
    expect(result.content[0].text).not.toContain('repeated');
  });
});

test('the manifest is in the order the IDs were given', async () => {
  const delay = { 'id-1': 60, 'id-2': 30, 'id-3': 0, 'id-4': 10 };
  callGraphAPI.mockImplementation(async (_token, _method, endpoint) => {
    const id = idOf(endpoint);
    await new Promise((resolve) => {
      setTimeout(resolve, delay[id]);
    });
    return message(id);
  });
  const emailIds = ['id-1', 'id-2', 'id-3', 'id-4'];
  const result = await handleBatchExportEmails({
    emailIds,
    format: 'json',
    outputDir: tmpDir,
  });
  expect(result._meta.manifest.map((entry) => entry.emailId)).toEqual(emailIds);
});

describe('sizes are bytes', () => {
  test.each(['json', 'markdown', 'csv'])('one message, %s', async (format) => {
    const savePath = path.join(tmpDir, `out.${format}`);
    const result = await handleExportEmail({ id: 'id-1', format, savePath });
    const { size } = fs.statSync(savePath);
    expect(result._meta.sizeBytes).toBe(size);
    expect(result.content[0].text).toContain(
      `| Size | ${size.toLocaleString()} bytes |`
    );
  });

  test('a batch', async () => {
    const result = await handleBatchExportEmails({
      emailIds: ['id-1', 'id-2'],
      format: 'json',
      outputDir: tmpDir,
    });
    const onDisk = fs
      .readdirSync(tmpDir)
      .reduce((sum, f) => sum + fs.statSync(path.join(tmpDir, f)).size, 0);
    expect(result._meta.totalBytes).toBe(onDisk);
  });
});
