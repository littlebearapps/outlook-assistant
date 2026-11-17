/**
 * A batch export item refused by our own code (#416 review): safe-write's
 * "Too many files named …" is an `ownError`. Each item shows its message,
 * not a bare "failed", and the result carries its next step once.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const mockWrite = { failOn: () => false };

jest.mock('../../utils/safe-write', () => {
  const actual = jest.requireActual('../../utils/safe-write');
  const { ownError } = jest.requireActual('../../utils/graph-failure');
  return {
    ...actual,
    writeClaimedFile: jest.fn((outputDir, base, ...rest) => {
      if (mockWrite.failOn(base)) {
        throw ownError(`Too many files named ${base} in ${outputDir}`, {
          nextStep:
            'Choose another output folder, or clear out old exports in this one.',
        });
      }
      return actual.writeClaimedFile(outputDir, base, ...rest);
    }),
  };
});

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleBatchExportEmails } = require('../../email/export');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

const STEP =
  'Next step: Choose another output folder, or clear out old exports in this one.';

let outputDir;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-export-own-'));
  callGraphAPI.mockImplementation((_t, _m, endpoint) => {
    if (endpoint.endsWith('/attachments')) {
      return Promise.resolve({
        value: [
          {
            name: 'report.pdf',
            contentBytes: Buffer.from('pdf').toString('base64'),
          },
        ],
      });
    }
    const id = endpoint.split('/').pop();
    return Promise.resolve({
      id,
      subject: `Subject ${id}`,
      receivedDateTime: '2026-01-01T09:00:00Z',
      from: { emailAddress: { address: 'a@example.com', name: 'A' } },
      body: { contentType: 'text', content: 'hello' },
      hasAttachments: true,
    });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  mockWrite.failOn = () => false;
  fs.rmSync(outputDir, { recursive: true, force: true });
});

const countOf = (text, needle) => text.split(needle).length - 1;

test('a refused message shows the refusal and one next step', async () => {
  mockWrite.failOn = (base) => !base.includes('report');

  const result = await handleBatchExportEmails({
    target: 'messages',
    emailIds: ['AAMk1', 'AAMk2', 'AAMk3'],
    format: 'json',
    outputDir,
  });

  const text = result.content[0].text;
  // Every message failed: an error (#420), still with each refusal.
  expect(result.isError).toBe(true);
  expect(result._meta.failed).toBe(3);
  expect(text).toMatch(/- ID `AAMk1`: Too many files named \S+ in /);
  expect(text).not.toMatch(/: failed\n/);
  expect(countOf(text, STEP)).toBe(1);
});

test('a refused attachment shows the refusal and one next step', async () => {
  mockWrite.failOn = (base) => base.includes('report');

  const result = await handleBatchExportEmails({
    target: 'messages',
    emailIds: ['AAMk1', 'AAMk2'],
    format: 'json',
    outputDir,
    includeAttachments: true,
  });

  const text = result.content[0].text;
  expect(result._meta.successful).toBe(2);
  expect(text).toMatch(
    /> - ID `AAMk1`: `report\.pdf`: Too many files named \S*report in /
  );
  expect(countOf(text, STEP)).toBe(1);
});

test('a Graph failure still shows status and code only, and the retry step (#420)', async () => {
  callGraphAPI.mockRejectedValue(
    Object.assign(
      new Error('API call failed with status 500: {"secret":"body"}'),
      { status: 500, graphCode: 'InternalServerError' }
    )
  );

  const result = await handleBatchExportEmails({
    target: 'messages',
    emailIds: ['AAMk1'],
    format: 'json',
    outputDir,
  });

  const text = result.content[0].text;
  expect(result.isError).toBe(true);
  expect(text).toContain('- ID `AAMk1`: 500 InternalServerError');
  expect(text).not.toContain('secret');
  expect(countOf(text, 'Next step: This is often temporary')).toBe(1);
});

test('a single export with a refused attachment shows the refusal and its next step', async () => {
  const { handleExportEmail } = require('../../email/export');
  mockWrite.failOn = (base) => base.includes('report');

  const result = await handleExportEmail({
    id: 'AAMk1',
    format: 'json',
    outputDir,
  });

  const text = result.content[0].text;
  expect(text).toMatch(/> - `report\.pdf`: Too many files named \S*report in /);
  expect(countOf(text, STEP)).toBe(1);
});

// #418 (live F6): one attachment that couldn't be written stopped the rest;
// a second attachment whose name was free was never attempted.
describe('one attachment that cannot be written does not stop the rest (#418)', () => {
  const TWO = {
    value: [
      {
        name: 'report.pdf',
        contentBytes: Buffer.from('pdf').toString('base64'),
      },
      {
        name: 'Receipt-2860-1441.pdf',
        contentBytes: Buffer.from('receipt').toString('base64'),
      },
    ],
  };
  const withTwo = () => {
    const base = callGraphAPI.getMockImplementation();
    callGraphAPI.mockImplementation((t, m, endpoint, ...rest) =>
      endpoint.endsWith('/attachments')
        ? Promise.resolve(TWO)
        : base(t, m, endpoint, ...rest)
    );
  };
  const savedFiles = () =>
    fs.readdirSync(outputDir).filter((f) => f.endsWith('.pdf'));

  test('single export: the second attachment is saved, the first listed as failed', async () => {
    const { handleExportEmail } = require('../../email/export');
    withTwo();
    mockWrite.failOn = (base) => base.includes('report');

    const result = await handleExportEmail({
      id: 'AAMk1',
      format: 'json',
      outputDir,
    });

    const text = result.content[0].text;
    expect(savedFiles()).toEqual([
      expect.stringMatching(/Receipt-2860-1441\.pdf$/),
    ]);
    expect(result._meta.attachmentsSaved).toBe(1);
    expect(text).toContain('### Attachments (1)');
    expect(text).toContain(
      '1 of 2 attachments was not saved (the message itself was exported). To get it,'
    );
    expect(text).toMatch(
      /> - `report\.pdf`: Too many files named \S*report in /
    );
    expect(countOf(text, STEP)).toBe(1);
  });

  test('both fail: each listed, one next step', async () => {
    const { handleExportEmail } = require('../../email/export');
    withTwo();
    mockWrite.failOn = (base) =>
      base.includes('report') || base.includes('Receipt');

    const result = await handleExportEmail({
      id: 'AAMk1',
      format: 'json',
      outputDir,
    });

    const text = result.content[0].text;
    expect(savedFiles()).toEqual([]);
    expect(text).toContain('2 of 2 attachments were not saved');
    expect(text).toContain('> - `report.pdf`: Too many files named');
    expect(text).toContain('> - `Receipt-2860-1441.pdf`: Too many files named');
    expect(countOf(text, STEP)).toBe(1);
  });

  test('a write that fails without our own text shows its label, not its message', async () => {
    const { handleExportEmail } = require('../../email/export');
    withTwo();
    const safeWrite = require('../../utils/safe-write');
    const actual = jest.requireActual('../../utils/safe-write');
    const original = safeWrite.writeClaimedFile.getMockImplementation();
    safeWrite.writeClaimedFile.mockImplementation((dir, base, ...rest) => {
      if (base.includes('report')) {
        throw Object.assign(
          new Error(`EACCES: permission denied, open '${dir}/x'`),
          {
            code: 'EACCES',
            path: `${dir}/x`,
          }
        );
      }
      return actual.writeClaimedFile(dir, base, ...rest);
    });

    let result;
    try {
      result = await handleExportEmail({
        id: 'AAMk1',
        format: 'json',
        outputDir,
      });
    } finally {
      safeWrite.writeClaimedFile.mockImplementation(original);
    }

    const text = result.content[0].text;
    expect(savedFiles()).toHaveLength(1);
    expect(text).toContain('> - `report.pdf`: EACCES');
    expect(text).not.toContain('permission denied');
  });

  test('batch: the other attachments are saved and the failure is named', async () => {
    withTwo();
    mockWrite.failOn = (base) => base.includes('report');

    const result = await handleBatchExportEmails({
      target: 'messages',
      emailIds: ['AAMk1'],
      format: 'json',
      outputDir,
      includeAttachments: true,
    });

    const text = result.content[0].text;
    expect(savedFiles()).toHaveLength(1);
    expect(text).toContain('| Attachments Saved | 1 |');
    expect(text).toMatch(/> - ID `AAMk1`: `report\.pdf`: Too many files named/);
    expect(countOf(text, STEP)).toBe(1);
  });
});
