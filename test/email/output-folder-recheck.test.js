/**
 * The output folder is checked again before each write. One that is no longer
 * the folder first checked is refused, with a next step.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { handleDownloadAttachment } = require('../../email/attachments');
const {
  handleExportEmail,
  handleBatchExportEmails,
} = require('../../email/export');
const { handleExportConversation } = require('../../email/conversations');
const { callGraphAPI, callGraphAPIRaw } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const {
  confineOutputDir,
  ensureOutputDir,
  makeClaimedDir,
  writeClaimedFile,
  writeExplicitFile,
  OutputPathError,
} = require('../../utils/safe-write');

const EMAIL = {
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Sam', address: 'sam@example.com' } },
  receivedDateTime: '2026-09-30T00:00:00Z',
  body: { contentType: 'text', content: 'hi' },
  hasAttachments: false,
};
const FILE = {
  '@odata.type': '#microsoft.graph.fileAttachment',
  id: 'a1',
  name: 'a.pdf',
  contentBytes: 'cGRm',
};
const REFUSED = /the folder changed after the export or download started/;

let scratch;
let tmp; // the allowed folder
let outside; // not allowed
let folder; // the output folder
let savedExportDir;
let hasAttachments;
/** Called with each request, before it is answered. */
let onRequest;

const describePosix = process.platform === 'win32' ? describe.skip : describe;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  scratch = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'oa-recheck-'))
  );
  [tmp, outside] = ['tmp', 'outside'].map((name) => path.join(scratch, name));
  folder = path.join(tmp, 'out');
  for (const dir of [tmp, outside, folder]) fs.mkdirSync(dir);
  jest.spyOn(os, 'tmpdir').mockReturnValue(tmp);
  jest.spyOn(os, 'homedir').mockReturnValue(path.join(scratch, 'home'));
  savedExportDir = process.env.OUTLOOK_EXPORT_DIR;
  delete process.env.OUTLOOK_EXPORT_DIR;

  hasAttachments = false;
  onRequest = () => {};
  ensureAuthenticated.mockResolvedValue('test_token');
  const answer = (endpoint) => {
    const email = { ...EMAIL, hasAttachments };
    if (endpoint.endsWith('/attachments')) return { value: [FILE] };
    if (endpoint.includes('/attachments/')) return FILE;
    return endpoint.endsWith('/messages') ? { value: [email] } : email;
  };
  callGraphAPI.mockImplementation((_token, _method, endpoint) => {
    onRequest(endpoint);
    return Promise.resolve(answer(endpoint));
  });
  callGraphAPIRaw.mockImplementation(() => {
    onRequest('$value');
    return Promise.resolve(Buffer.from('Subject: Hello\r\n\r\nhi'));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (savedExportDir === undefined) delete process.env.OUTLOOK_EXPORT_DIR;
  else process.env.OUTLOOK_EXPORT_DIR = savedExportDir;
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Make `dir` a link to `target`. */
function replaceWithLink(dir, target = outside) {
  if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}-before`);
  fs.symlinkSync(target, dir);
}

/** Run `change` once, when a request matching `pattern` is made. */
function duringRequest(pattern, change) {
  let done = false;
  onRequest = (endpoint) => {
    if (done || !pattern.test(endpoint)) return;
    done = true;
    change();
  };
}

const batch = (extra) => (outputDir) =>
  handleBatchExportEmails({ emailIds: ['m1'], outputDir, ...extra });
const thread = (format) => (outputDir) =>
  handleExportConversation({ conversationId: 'c1', format, outputDir });
const saveTo = (extra) => (dir) =>
  handleExportEmail({ id: 'm1', savePath: path.join(dir, 'x.md'), ...extra });

const CALLS = [
  ['message', (outputDir) => handleExportEmail({ id: 'm1', outputDir })],
  [
    'message as eml',
    (outputDir) => handleExportEmail({ id: 'm1', format: 'eml', outputDir }),
  ],
  [
    'message to a savePath folder',
    (dir) => handleExportEmail({ id: 'm1', savePath: `${dir}/` }),
  ],
  ['message to a savePath file', saveTo()],
  ['message to a savePath file, overwrite', saveTo({ overwrite: true })],
  ['messages', batch()],
  ['messages csv', batch({ format: 'csv' })],
  ...['eml', 'mbox', 'markdown', 'json', 'html', 'csv'].map((format) => [
    `conversation ${format}`,
    thread(format),
  ]),
  [
    'attachment download',
    (outputDir) =>
      handleDownloadAttachment({
        messageId: 'm1',
        attachmentId: 'a1',
        outputDir,
      }),
  ],
];

function expectRefused(result) {
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(REFUSED);
  expect(result.content[0].text).toContain('Next step');
}

describePosix.each(CALLS)('%s', (_label, run) => {
  test('refuses a folder that is not the one first checked', async () => {
    fs.writeFileSync(path.join(outside, 'x.md'), 'original');
    duringRequest(/./, () => replaceWithLink(folder));

    expectRefused(await run(folder));
    expect(fs.readdirSync(outside)).toEqual(['x.md']);
    expect(fs.readFileSync(path.join(outside, 'x.md'), 'utf8')).toBe(
      'original'
    );
  });

  test('refuses a new folder when the one above it is not', async () => {
    duringRequest(/./, () => replaceWithLink(folder));

    expectRefused(await run(path.join(folder, 'new', 'deeper')));
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test('refuses a link in place of a new folder', async () => {
    const wanted = path.join(folder, 'new');
    duringRequest(/./, () => replaceWithLink(wanted));

    expectRefused(await run(wanted));
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test('refuses a different allowed folder', async () => {
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    duringRequest(/./, () => replaceWithLink(folder, other));

    expectRefused(await run(folder));
    expect(fs.readdirSync(other)).toEqual([]);
  });

  test('accepts a plain folder at the same path', async () => {
    duringRequest(/./, () => {
      fs.renameSync(folder, `${folder}-before`);
      fs.mkdirSync(folder);
    });

    expect((await run(folder)).isError).toBeUndefined();
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });
});

describePosix('the output folder is checked again for attachments', () => {
  beforeEach(() => {
    hasAttachments = true;
  });

  test.each([
    ['message', (dir) => handleExportEmail({ id: 'm1', outputDir: dir })],
    ['message to a savePath file', saveTo()],
    ['conversation markdown', thread('markdown')],
    [
      'conversation eml',
      (outputDir) =>
        handleExportConversation({
          conversationId: 'c1',
          format: 'eml',
          outputDir,
          includeAttachments: true,
        }),
    ],
  ])(
    '%s: reports them as not saved, and keeps the export',
    async (_label, run) => {
      // The eml export writes into a folder of its own: have one there too.
      const own = '2026-09-30_Hello_conversation';
      fs.mkdirSync(path.join(outside, own));
      duringRequest(/\/attachments$/, () => replaceWithLink(folder));

      const result = await run(folder);

      expect(result.isError).toBeUndefined(); // The message was exported
      expect(JSON.stringify(result)).toMatch(REFUSED);
      expect(fs.readdirSync(outside)).toEqual([own]);
      expect(fs.readdirSync(path.join(outside, own))).toEqual([]);
    }
  );

  // A batch reads a message's attachments before it writes its file (#264).
  test('messages: refuses the message too', async () => {
    duringRequest(/\/attachments$/, () => replaceWithLink(folder));

    const result = await batch({ includeAttachments: true })(folder);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(REFUSED);
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describePosix('each step checks the folder', () => {
  /** Run `change` just before the first call of an fs function. */
  const before = (name, change) => {
    const real = fs[name];
    let done = false;
    jest.spyOn(fs, name).mockImplementation((...args) => {
      if (!done) {
        done = true;
        change();
      }
      return real(...args);
    });
  };
  const refused = (fn) => {
    expect(fn).toThrow(OutputPathError);
    expect(fn).toThrow(REFUSED);
  };

  test('a new file is checked before its content is written', () => {
    before('openSync', () => replaceWithLink(folder));
    const written = jest.spyOn(fs, 'writeFileSync');

    refused(() => writeClaimedFile(folder, 'a', 'md', null, 'content'));
    expect(written).not.toHaveBeenCalled();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test('a new file must be the one at its path', () => {
    const realOpen = fs.openSync;
    jest.spyOn(fs, 'openSync').mockImplementationOnce((...args) => {
      replaceWithLink(folder);
      const fd = realOpen(...args);
      fs.unlinkSync(folder);
      fs.renameSync(`${folder}-before`, folder);
      return fd;
    });
    const written = jest.spyOn(fs, 'writeFileSync');

    expect(() => writeClaimedFile(folder, 'a', 'md', null, 'content')).toThrow(
      REFUSED
    );
    expect(written).not.toHaveBeenCalled();
    // It isn't the file at that path, so it is not removed by path.
    expect(fs.statSync(path.join(outside, 'a.md')).size).toBe(0);
  });

  test('a new folder is checked before anything goes in it', () => {
    before('mkdirSync', () => replaceWithLink(folder));
    refused(() => ensureOutputDir(path.join(folder, 'new', 'deeper')));
    expect(fs.existsSync(path.join(outside, 'new', 'deeper'))).toBe(false);
  });

  test("an export's own folder is checked", () => {
    before('mkdirSync', () => replaceWithLink(folder));
    expect(() => makeClaimedDir(folder, 'thread')).toThrow(REFUSED);
  });

  test('replacing a file checks the folder first', () => {
    const target = path.join(folder, 'x.md');
    const other = path.join(outside, 'x.md');
    fs.writeFileSync(target, 'original');
    fs.writeFileSync(other, 'original');
    const realWrite = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      realWrite(...args);
      replaceWithLink(folder);
    });
    const rename = jest.spyOn(fs, 'renameSync');

    expect(() => writeExplicitFile(target, 'new', { overwrite: true })).toThrow(
      REFUSED
    );
    expect(rename.mock.calls.map(([from]) => from)).toEqual([folder]);
    expect(fs.readFileSync(other, 'utf8')).toBe('original');
  });

  test('clean-up checks the folder first', async () => {
    const wanted = path.join(folder, 'new');
    fs.mkdirSync(path.join(outside, 'new'));
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      replaceWithLink(folder);
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    });

    const result = await handleExportEmail({ id: 'm1', outputDir: wanted });

    expect(result.isError).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(['new']);
    // What could not be removed at least has nothing in it.
    const [left] = fs.readdirSync(path.join(`${folder}-before`, 'new'));
    expect(fs.statSync(path.join(`${folder}-before`, 'new', left)).size).toBe(
      0
    );
  });
});

describePosix('folders that are links to begin with still work', () => {
  // Each makes one of the allowed folders a link, and gives its path.
  const ROOTS = {
    'the temp directory': () => {
      const link = path.join(scratch, 'link');
      fs.symlinkSync(outside, link);
      os.tmpdir.mockReturnValue(link);
      return link;
    },
    '~/Downloads': () => {
      const link = path.join(scratch, 'home', 'Downloads');
      fs.mkdirSync(path.dirname(link));
      fs.symlinkSync(outside, link);
      return link;
    },
    OUTLOOK_EXPORT_DIR: () => {
      const link = path.join(scratch, 'link');
      fs.symlinkSync(outside, link);
      process.env.OUTLOOK_EXPORT_DIR = link;
      return link;
    },
  };

  test.each(Object.keys(ROOTS))('%s', async (name) => {
    const root = ROOTS[name]();

    for (const [, run] of CALLS) {
      const result = await run(path.join(root, 'new'));
      expect(result.isError).toBeUndefined();
      fs.rmSync(path.join(outside, 'new'), { recursive: true });
    }
  });

  test('a link to a folder, given as the output folder', async () => {
    const link = path.join(tmp, 'link');
    fs.symlinkSync(folder, link);
    for (const [, run] of CALLS) {
      expect((await run(link)).isError).toBeUndefined();
      fs.rmSync(folder, { recursive: true });
      fs.mkdirSync(folder);
    }
  });
});

test('a path the system spells differently is still the same folder', () => {
  // As with letter case on macOS and Windows, or Windows' short names.
  const real = fs.realpathSync.native;
  jest
    .spyOn(fs.realpathSync, 'native')
    .mockImplementation((p) => real(p).replace(/out$/, 'OUT'));
  const dir = confineOutputDir(folder);

  expect(ensureOutputDir(dir)).toEqual([]);
  expect(writeClaimedFile(dir, 'a', 'md', null, 'x')).toBe(
    path.join(folder, 'a.md')
  );
});

// Node gives 64-bit IDs as signed numbers, so all ones is -1n.
test.each([0n, -1n, 0xffffffffffffffffn])(
  'a filesystem without file IDs (%s) can still be written to',
  (ino) => {
    const realStat = fs.fstatSync;
    jest
      .spyOn(fs, 'fstatSync')
      .mockImplementation((...args) =>
        Object.assign(realStat(...args), { ino })
      );
    const file = writeClaimedFile(folder, 'a', 'md', null, 'x');
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
  }
);

describePosix('a folder whose real path the system cannot name', () => {
  // As on a Windows volume without a drive letter.
  beforeEach(() => {
    const real = fs.realpathSync.native;
    jest.spyOn(fs.realpathSync, 'native').mockImplementation((p) => {
      if (p.startsWith(folder)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT', path: p });
      }
      return real(p);
    });
  });

  test.each(CALLS)('%s: is written to', async (_label, run) => {
    expect((await run(folder)).isError).toBeUndefined();
    const wanted = path.join(folder, 'new', 'deeper');
    expect((await run(wanted)).isError).toBeUndefined();
    expect(fs.readdirSync(wanted)).toHaveLength(1);
  });

  test('is refused when it is a link, or below one', () => {
    fs.mkdirSync(path.join(outside, 'sub'));
    replaceWithLink(folder);
    for (const dir of [folder, path.join(folder, 'sub')]) {
      expect(() => writeClaimedFile(dir, 'a', 'md', null, 'x')).toThrow(
        REFUSED
      );
      expect(() => ensureOutputDir(path.join(dir, 'new'))).toThrow(REFUSED);
    }
    expect(fs.readdirSync(outside)).toEqual(['sub']);
  });

  test('is refused when it leads nowhere', () => {
    replaceWithLink(folder, path.join(scratch, 'gone'));
    expect(() => writeClaimedFile(folder, 'a', 'md', null, 'x')).toThrow(
      REFUSED
    );
  });

  test('is not taken to be there when it is gone', () => {
    fs.rmdirSync(folder);
    const open = jest.spyOn(fs, 'openSync');
    expect(() => writeClaimedFile(folder, 'a', 'md', null, 'x')).toThrow(
      expect.objectContaining({ code: 'ENOENT' })
    );
    expect(open).not.toHaveBeenCalled();
  });
});
