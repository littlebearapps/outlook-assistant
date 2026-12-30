/**
 * Exports to one of the allowed folders itself: ~/Downloads, ~/Documents,
 * OUTLOOK_EXPORT_DIR or the temp folder. Such a path always names a folder,
 * also when it doesn't exist yet, however it is written.
 *
 * Whole calls through the dispatcher. The home, temp and export folders are
 * separate scratch folders, so nothing outside the allowed ones counts as
 * inside by accident, and every test checks all that is on disk afterwards.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const {
  confineOutputDir,
  makeClaimedDir,
  writeClaimedFile,
  writeExplicitFile,
} = require('../../utils/safe-write');

const posix = process.platform === 'win32' ? test.skip : test;
const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

const MESSAGE = {
  id: 'm1',
  subject: 'Quote',
  receivedDateTime: '2026-03-01T10:00:00Z',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  body: { contentType: 'text', content: 'hi' },
  hasAttachments: true,
};
const FILE = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: 'note.txt',
  contentType: 'text/plain',
  contentBytes: Buffer.from('attached').toString('base64'),
};

let scratch;
let home;
let tmp;
let exportDir;

const run = (args, extra, name = 'export') =>
  createRequestHandler(TOOLS)(
    { method: 'tools/call', params: { name, arguments: args }, id: 1 },
    extra
  );
const exportTo = (savePath, args = {}, extra) =>
  run({ id: 'm1', savePath, ...args }, extra);
const textOf = (result) => result.content[0].text;

/** Everything in the scratch folder, folders with a slash at the end. */
function onDisk(dir = scratch) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory()
      ? [`${path.relative(scratch, full)}/`, ...onDisk(full)]
      : [path.relative(scratch, full)];
  });
}
const filesOnDisk = () => onDisk().filter((entry) => !entry.endsWith('/'));

/** The message and its attachment were saved in `folder`, and nothing else. */
function expectSavedIn(result, folder) {
  expect(result.isError ? textOf(result) : '').toBe('');
  expect(path.dirname(result._meta.filePath)).toBe(folder);
  expect(result._meta.attachmentsSaved).toBe(1);
  const files = filesOnDisk().map((file) => path.join(scratch, file));
  expect(files).toHaveLength(2);
  expect(files).toContain(result._meta.filePath);
  expect(files.every((file) => path.dirname(file) === folder)).toBe(true);
  expect(files.some((file) => file.endsWith('_note.txt'))).toBe(true);
}

/** Refused before sign-in, with a next step, and nothing on disk changed. */
function expectRefused(result, before) {
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain('Next step:');
  expect(tokenStorage.getValidAccessToken).not.toHaveBeenCalled();
  expect(onDisk()).toEqual(before);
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
    .mockResolvedValue(Buffer.from('Subject: Quote\r\n\r\nhi'));
  scratch = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'oa-folder-'))
  );
  home = path.join(scratch, 'home');
  tmp = path.join(scratch, 'tmp');
  exportDir = path.join(scratch, 'srv', 'mail'); // nor does `srv` exist
  fs.mkdirSync(home);
  jest.spyOn(os, 'homedir').mockReturnValue(home);
  jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
  process.env.OUTLOOK_EXPORT_DIR = exportDir;
});

afterEach(() => {
  delete process.env.OUTLOOK_EXPORT_DIR;
  jest.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Each allowed folder: its path, and how a caller would write it. */
const FOLDERS = [
  ['~/Downloads', () => path.join(home, 'Downloads'), () => '~/Downloads'],
  ['~/Documents', () => path.join(home, 'Documents'), () => '~/Documents'],
  ['OUTLOOK_EXPORT_DIR', () => exportDir, () => exportDir],
  ['the temp folder', () => tmp, () => tmp],
];

/** Other ways to write the same path. */
const SPELLINGS = [
  ['as it is', (p) => p],
  ['with a slash at the end', (p) => `${p}/`],
  ['with extra slashes', (p) => p.replace(/\/(?=[^/]+$)/, '///')],
  ['with /. at the end', (p) => `${p}/.`],
  ['with /./ inside', (p) => p.replace(/\/(?=[^/]+$)/, '/./')],
  ['by way of ..', (p) => `${p}/x/..`],
];

test.each(['/', '/.', '//./'])(
  'any savePath ending in %s names a folder',
  async (end) => {
    const result = await exportTo(`~/Downloads/new${end}`);

    expectSavedIn(result, path.join(home, 'Downloads', 'new'));
  }
);

/** Names the server chooses, where a missing allowed folder should go. */
describe('a file name that is the name of an allowed folder', () => {
  const archive = () => path.join(home, 'Downloads', 'archive');
  const download = () =>
    run(
      {
        action: 'download',
        messageId: 'm1',
        attachmentId: 'a1',
        outputDir: '~/Downloads',
      },
      undefined,
      'attachments'
    );
  const named = (name) =>
    graph.callGraphAPI.mockResolvedValue({ ...FILE, name });

  test.each([
    ['the export folder', () => archive()],
    ['a folder it is in', () => path.join(archive(), 'mail')],
  ])('%s: the file gets a number', async (_, configured) => {
    process.env.OUTLOOK_EXPORT_DIR = configured();
    named('archive');

    const { _meta } = await download();

    expect(_meta.savedPath).toBe(`${archive()}-1`);
    expect(filesOnDisk()).toEqual([path.relative(scratch, `${archive()}-1`)]);
  });

  test('on a Mac, letter case makes no difference', async () => {
    process.env.OUTLOOK_EXPORT_DIR = archive();
    named('Archive');
    const { platform } = process;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const { _meta } = await download();
      expect(path.basename(_meta.savedPath)).toBe('Archive-1');
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  test('any other name is kept', async () => {
    process.env.OUTLOOK_EXPORT_DIR = archive();
    named('archive.zip');

    expect((await download())._meta.savedPath).toBe(`${archive()}.zip`);
  });
});

describe.each(FOLDERS)('savePath is %s', (_, folder, written) => {
  describe.each(SPELLINGS)('%s', (__, spell) => {
    test('missing: it is made, and everything is saved in it', async () => {
      const result = await exportTo(spell(written()));

      expectSavedIn(result, folder());
      if (process.platform !== 'win32') {
        expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
      }
    });

    test('present: everything is saved in it', async () => {
      fs.mkdirSync(folder(), { recursive: true });
      fs.chmodSync(folder(), 0o755);

      const result = await exportTo(spell(written()));

      expectSavedIn(result, folder());
      if (process.platform !== 'win32') {
        expect(fs.statSync(folder()).mode & 0o777).toBe(0o755);
      }
    });
  });

  test.each(['markdown', 'eml', 'json', 'csv'])(
    'missing, as %s with overwrite: a folder all the same',
    async (format) => {
      const result = await exportTo(written(), { format, overwrite: true });

      expectSavedIn(result, folder());
      expect(result._meta.replaced).toBe(false);
    }
  );

  test('a later download to it works', async () => {
    await exportTo(written());

    const result = await run(
      {
        action: 'download',
        messageId: 'm1',
        attachmentId: 'a1',
        outputDir: written(),
      },
      undefined,
      'attachments'
    );

    expect(result._meta.savedPath).toBe(path.join(folder(), 'note.txt'));
  });

  posix('through a linked parent folder', async () => {
    fs.mkdirSync(path.dirname(folder()), { recursive: true });
    const link = path.join(scratch, 'link');
    fs.symlinkSync(path.dirname(folder()), link);

    const result = await exportTo(path.join(link, path.basename(folder())));

    fs.unlinkSync(link);
    expectSavedIn(result, folder());
  });

  describe('missing, and nothing to save: no folder is left', () => {
    let before;
    beforeEach(() => {
      before = onDisk();
    });

    test('the message is gone', async () => {
      graph.callGraphAPI.mockRejectedValue(
        Object.assign(new Error('404'), { status: 404 })
      );
      expect((await exportTo(written())).isError).toBe(true);
      expect(onDisk()).toEqual(before);
    });

    test('the disk is full', async () => {
      jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      });
      expect((await exportTo(written())).isError).toBe(true);
      expect(onDisk()).toEqual(before);
    });

    test('the call is cancelled', async () => {
      const controller = new AbortController();
      graph.callGraphAPI.mockImplementation(() => {
        controller.abort();
        return Promise.resolve(MESSAGE);
      });
      await exportTo(written(), {}, { signal: controller.signal }).catch(
        () => {}
      );
      expect(onDisk()).toEqual(before);
    });
  });

  describe('a file has taken its place', () => {
    let before;
    beforeEach(() => {
      fs.mkdirSync(path.dirname(folder()), { recursive: true });
      fs.writeFileSync(folder(), 'an older export');
      before = onDisk();
    });
    afterEach(() => {
      expect(fs.readFileSync(folder(), 'utf8')).toBe('an older export');
    });

    /** Every way to write there. */
    test.each([
      ['savePath', (p) => ({ savePath: p })],
      ['savePath, overwrite', (p) => ({ savePath: p, overwrite: true })],
      ['savePath/', (p) => ({ savePath: `${p}/`, overwrite: true })],
      ['outputDir', (p) => ({ outputDir: p })],
      ['a file in it', (p) => ({ savePath: `${p}/a.md`, overwrite: true })],
      ['a folder in it', (p) => ({ outputDir: `${p}/new` })],
      [
        'a batch',
        (p) => ({ target: 'messages', emailIds: ['m1'], outputDir: p }),
      ],
      [
        'a conversation',
        (p) => ({ target: 'conversation', conversationId: 'c1', outputDir: p }),
      ],
    ])('%s: refused, and the file is kept', async (__, args) => {
      const result = await run({ id: 'm1', ...args(written()) });

      expectRefused(result, before);
      expect(textOf(result)).toContain(`move or rename ${folder()} `);
    });
  });
});

describe('folders inside one another', () => {
  const nested = () => path.join(home, 'Downloads', 'a', 'mail');

  test('an export folder below ~/Downloads, neither there yet', async () => {
    process.env.OUTLOOK_EXPORT_DIR = nested();
    expectSavedIn(await exportTo(nested()), nested());
  });

  test('a dotted export folder below ~/Downloads', async () => {
    const dotted = path.join(home, 'Downloads', '.mail');
    process.env.OUTLOOK_EXPORT_DIR = dotted;
    expectSavedIn(await exportTo(dotted), dotted);
  });

  test('a folder the export folder is in is a folder too', async () => {
    process.env.OUTLOOK_EXPORT_DIR = nested();
    const parent = path.dirname(nested());
    expectSavedIn(await exportTo(parent), parent);
  });

  test('a file where a folder above the export folder should be is never replaced', async () => {
    const archive = path.join(tmp, 'archive');
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(archive, 'mine');
    process.env.OUTLOOK_EXPORT_DIR = path.join(archive, 'mail');
    const before = onDisk();

    expectRefused(await exportTo(archive, { overwrite: true }), before);
    expect(fs.readFileSync(archive, 'utf8')).toBe('mine');
  });

  test('the home folder as export folder', async () => {
    process.env.OUTLOOK_EXPORT_DIR = '~';
    expectSavedIn(await exportTo('~'), home);
  });

  test('~/Downloads, when the home folder is the export folder', async () => {
    process.env.OUTLOOK_EXPORT_DIR = home;
    expectSavedIn(await exportTo('~/Downloads'), path.join(home, 'Downloads'));
  });
});

test('a file name in a missing allowed folder is still a file', async () => {
  const result = await exportTo('~/Downloads/quote');

  expect(result._meta.filePath).toBe(path.join(home, 'Downloads', 'quote'));
  expectSavedIn(result, path.join(home, 'Downloads'));
});

posixDescribe('links', () => {
  test('~/Downloads leads to a folder elsewhere', async () => {
    const real = path.join(scratch, 'data');
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(home, 'Downloads'));

    const result = await exportTo('~/Downloads');

    fs.unlinkSync(path.join(home, 'Downloads'));
    expectSavedIn(result, real);
  });

  test.each([undefined, true])(
    '~/Downloads leads nowhere: refused (overwrite: %s)',
    async (overwrite) => {
      fs.symlinkSync(path.join(scratch, 'gone'), path.join(home, 'Downloads'));
      const before = onDisk();

      const result = await exportTo('~/Downloads', { overwrite });

      expectRefused(result, before);
      expect(textOf(result)).toContain('a link that does not lead to a folder');
    }
  );

  test('the home folder is reached through a link', async () => {
    const link = path.join(scratch, 'me');
    fs.symlinkSync(home, link);
    os.homedir.mockReturnValue(link);

    const result = await exportTo('~/Downloads');

    fs.unlinkSync(link);
    expectSavedIn(result, path.join(home, 'Downloads'));
  });
});

/** The writers check for themselves, whatever path a handler passes. */
describe('the file writer', () => {
  const refusal = (write) => {
    let error;
    try {
      write();
    } catch (e) {
      error = e;
    }
    expect(error?.name).toBe('OutputPathError');
    expect(error.nextStep).toEqual(expect.any(String));
    expect(filesOnDisk()).toEqual([]);
    return error.message;
  };

  test.each(FOLDERS)('never writes a file at %s', (_, folder) => {
    const before = onDisk();
    for (const overwrite of [false, true]) {
      expect(
        refusal(() => writeExplicitFile(folder(), 'x', { overwrite }))
      ).toContain('exports are saved in that folder');
    }
    expect(onDisk()).toEqual(before);
  });

  test('names no file or folder outside the allowed folders', () => {
    expect(
      refusal(() => writeClaimedFile(home, 'note', 'txt', null, 'x'))
    ).toContain('can only write inside');
    expect(refusal(() => makeClaimedDir(home, 'mail'))).toContain(
      'can only write inside'
    );
    expect(onDisk()).toEqual(['home/']);
  });

  test('accepts what it confined before', () => {
    const dir = confineOutputDir('~/Downloads/new');
    fs.mkdirSync(dir, { recursive: true });
    const folder = makeClaimedDir(dir, 'mail');
    expect(writeClaimedFile(folder, 'note', 'txt', null, 'x')).toBe(
      path.join(folder, 'note.txt')
    );
  });
});

/** An allowed folder that stops being one while the message is fetched. */
test.each([
  ['a message', { id: 'm1' }],
  ['a CSV batch', { target: 'messages', emailIds: ['m1'], format: 'csv' }],
  ['a batch', { target: 'messages', emailIds: ['m1'] }],
  ['a conversation', { target: 'conversation', conversationId: 'c1' }],
])(
  '%s: attachments stay out of a folder that is no longer allowed',
  async (_, args) => {
    const answer = graph.callGraphAPI.getMockImplementation();
    graph.callGraphAPI.mockImplementation(
      (token, method, endpoint, ...rest) => {
        if (endpoint.endsWith('/attachments')) {
          process.env.OUTLOOK_EXPORT_DIR = path.join(scratch, 'other');
        }
        return answer(token, method, endpoint, ...rest);
      }
    );

    const result = await run({
      ...args,
      outputDir: exportDir,
      includeAttachments: true,
    });

    expect(filesOnDisk().filter((file) => file.includes('note'))).toEqual([]);
    expect(textOf(result)).toContain('Next step');
  }
);
