/**
 * Exports and downloads with no path given (#589): they go into a folder only
 * the user can open, so nobody else on the computer can list the subjects and
 * attachment names. Paths the caller gives are used as they are.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');

const call = createRequestHandler(TOOLS);
const posix = process.platform === 'win32' ? test.skip : test;

/** Says whose it is, and nothing about the mail. */
const PRIVATE = /^outlook-assistant-[a-z0-9]+$/i;
const SUBJECT = 'Confidential redundancy proposal';
const MESSAGE = {
  id: 'm1',
  subject: SUBJECT,
  receivedDateTime: '2026-03-01T10:00:00Z',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  body: { contentType: 'text', content: 'hi' },
  hasAttachments: true,
};
const FILE = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: 'Severance terms.pdf',
  contentType: 'application/pdf',
  contentBytes: Buffer.from('pdf').toString('base64'),
};

/** Every call that writes to the default place, and where it says it wrote. */
const thread = (format) => ({
  target: 'conversation',
  conversationId: 'c1',
  format,
});
const CALLS = [
  ['a message', 'export', { id: 'm1' }],
  ['a message as csv', 'export', { id: 'm1', format: 'csv' }],
  ...['markdown', 'json', 'html', 'csv', 'mbox', 'eml'].map((format) => [
    `a conversation as ${format}`,
    'export',
    thread(format),
  ]),
  [
    'an attachment',
    'attachments',
    { action: 'download', messageId: 'm1', attachmentId: 'a1' },
  ],
];
const DOWNLOAD = CALLS.at(-1).slice(1);
const writtenBy = ({ _meta }) =>
  _meta.savedPath || _meta.filePath || _meta.files[0];

let scratch;
let tmp;

const run = (name, args, extra) =>
  call(
    { method: 'tools/call', params: { name, arguments: args }, id: 1 },
    extra
  );

/** Run a call that must work; gives the path of what it wrote. */
async function write(name, args) {
  const result = await run(name, args);
  expect(result.isError ? result.content[0].text : '').toBe('');
  const file = writtenBy(result);
  expect(fs.existsSync(file)).toBe(true);
  return file;
}

/** The entry of the temp folder that `file` is in. */
const topOf = (file) =>
  path.join(tmp, path.relative(tmp, file).split(path.sep)[0]);

function diskFull() {
  return jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
  });
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  graph.callGraphAPI.mockReset().mockImplementation((_t, _m, endpoint) => {
    if (endpoint.endsWith('/attachments')) {
      return Promise.resolve({ value: [FILE] });
    }
    if (endpoint.includes('/attachments/')) return Promise.resolve(FILE);
    return Promise.resolve(
      endpoint.endsWith('/messages') ? { value: [MESSAGE] } : MESSAGE
    );
  });
  graph.callGraphAPIRaw
    .mockReset()
    .mockResolvedValue(Buffer.from('Subject: x\r\n\r\nhi'));
  scratch = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'oa-589-'))
  );
  tmp = path.join(scratch, 'tmp');
  fs.mkdirSync(tmp);
  fs.chmodSync(tmp, 0o1777);
  jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('with no path given', () => {
  test.each(CALLS)(
    '%s shows no name in the temp folder',
    async (_, ...args) => {
      const file = await write(...args);

      const [folder, ...others] = fs.readdirSync(tmp);
      expect(others).toEqual([]);
      expect(folder).toMatch(PRIVATE);
      expect(path.dirname(file).startsWith(path.join(tmp, folder))).toBe(true);
      const stat = fs.lstatSync(path.join(tmp, folder));
      expect(stat.isDirectory()).toBe(true);
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o700);
        expect(stat.uid).toBe(process.getuid());
      }
    }
  );

  test('the result gives the full path of the file', async () => {
    for (const [, name, args] of CALLS) {
      const result = await run(name, args);
      const { text } = result.content[0];
      // Conversation results give the folder, then the names in it.
      expect(text).toContain(
        args.target ? path.dirname(writtenBy(result)) : writtenBy(result)
      );
    }
  });

  test('later calls use the same folder, and replace nothing', async () => {
    const [first, second] = [
      await write(...DOWNLOAD),
      await write(...DOWNLOAD),
    ];
    const exported = await write('export', { id: 'm1' });

    expect(path.basename(first)).toBe('Severance terms.pdf');
    expect(path.basename(second)).toBe('Severance terms-1.pdf');
    expect(new Set([first, second, exported].map(path.dirname)).size).toBe(1);
  });
});

describe('a folder that is no longer the one it made is not used', () => {
  let elsewhere;
  beforeEach(() => {
    elsewhere = path.join(scratch, 'elsewhere');
    fs.mkdirSync(elsewhere);
  });

  test.each([
    ['is gone', () => {}],
    ['is now a link', (at) => fs.symlinkSync(elsewhere, at)],
    ['is now another folder', (at) => fs.mkdirSync(at, { mode: 0o700 })],
    ['is now a file', (at) => fs.writeFileSync(at, 'planted')],
  ])('it %s', async (_, plant) => {
    const folder = topOf(await write(...DOWNLOAD));
    expect(path.basename(folder)).toMatch(PRIVATE);
    // Kept, so that the new entry can't get the same inode number.
    fs.renameSync(folder, path.join(scratch, 'old'));
    plant(folder);

    const next = topOf(await write(...DOWNLOAD));

    expect(next).not.toBe(folder);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      expect(fs.readdirSync(folder)).toEqual([]);
    }
  });

  posix('others can open it', async () => {
    const folder = topOf(await write(...DOWNLOAD));
    fs.chmodSync(folder, 0o755);

    const next = topOf(await write(...DOWNLOAD));

    expect(next).not.toBe(folder);
    expect(fs.lstatSync(next).mode & 0o777).toBe(0o700);
  });

  posix.each([
    ['a link', (at) => fs.symlinkSync(elsewhere, at)],
    ['a folder', (at) => fs.mkdirSync(at)],
  ])('%s made under its name first', async (_, plant) => {
    const mkdir = fs.mkdirSync;
    let planted = null;
    jest.spyOn(fs, 'mkdirSync').mockImplementation((dir, ...rest) => {
      if (!planted && path.dirname(dir) === tmp) {
        planted = dir;
        plant(dir);
      }
      return mkdir(dir, ...rest);
    });

    const file = await write(...DOWNLOAD);

    expect(planted).not.toBeNull();
    expect(topOf(file)).not.toBe(planted);
    expect(fs.readdirSync(planted)).toEqual([]);
  });
});

describe('leaves no folder behind', () => {
  test.each(CALLS)('%s that cannot be written', async (_, ...args) => {
    const full = diskFull();
    const result = await run(...args);
    full.mockRestore();

    expect(result.isError).toBe(true);
    expect(fs.readdirSync(tmp)).toEqual([]);
    await write(...args); // and the next call works
  });

  test.each(CALLS)('%s cancelled before it writes', async (_, ...args) => {
    const controller = new AbortController();
    const answer = graph.callGraphAPI.getMockImplementation();
    graph.callGraphAPI.mockImplementation((...request) => {
      controller.abort();
      return answer(...request);
    });
    await run(...args, { signal: controller.signal });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  test('one removed as soon as it was made is not used again', async () => {
    const lstat = fs.lstatSync;
    let gone = false;
    jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      // The read of what the new folder is, just after mkdir.
      if (!gone && options?.bigint && PRIVATE.test(path.basename(file))) {
        gone = true;
        fs.rmdirSync(file);
      }
      return lstat(file, options);
    });
    await run(...DOWNLOAD);
    expect(gone).toBe(true);

    expect(fs.existsSync(await write(...DOWNLOAD))).toBe(true);
  });

  test('a later failure keeps the folder and what is in it', async () => {
    const file = await write(...DOWNLOAD);
    const full = diskFull();
    await run('export', { id: 'm1' });
    full.mockRestore();
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });
});

describe('a path the caller gives is used as it is', () => {
  test.each(CALLS)('%s to the temp folder itself', async (_, name, args) => {
    const file = await write(name, { ...args, outputDir: tmp });
    // eml makes a folder for its files
    expect(topOf(file)).toBe(args.format === 'eml' ? path.dirname(file) : file);
  });

  test('a file and a new folder inside the temp folder', async () => {
    const savePath = path.join(tmp, 'mine.md');
    expect(await write('export', { id: 'm1', savePath })).toBe(savePath);
    const outputDir = path.join(tmp, 'new', 'deep');
    const file = await write(DOWNLOAD[0], { ...DOWNLOAD[1], outputDir });
    expect(path.dirname(file)).toBe(outputDir);
  });

  test('so is a path an earlier result gave', async () => {
    const file = await write('export', { id: 'm1' });
    const outputDir = path.dirname(file);
    const beside = await write('export', { id: 'm1', outputDir });
    expect(path.dirname(beside)).toBe(outputDir);
    const again = { id: 'm1', savePath: file };
    expect((await run('export', again)).content[0].text).toContain(
      'File already exists'
    );
    expect(await write('export', { ...again, overwrite: true })).toBe(file);
  });
});
