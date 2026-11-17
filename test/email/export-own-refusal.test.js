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
  expect(text).toMatch(/> - ID `AAMk1`: Too many files named \S*report in /);
  expect(countOf(text, STEP)).toBe(1);
});

test('a Graph failure still shows status and code only, with no next step line', async () => {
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
  expect(text).toContain('- ID `AAMk1`: 500 InternalServerError');
  expect(text).not.toContain('secret');
  expect(text).not.toContain('Next step:');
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
  expect(text).toMatch(/not saved: Too many files named \S*report in /);
  expect(countOf(text, STEP)).toBe(1);
});
