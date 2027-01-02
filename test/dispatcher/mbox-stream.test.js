/** A conversation archive is written in order as downloads arrive (#560). */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setImmediate: tick } = require('timers/promises');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { cancelledError } = require('../../utils/graph-failure');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);
let scratch;
let outputDir;
let archive;
let messages;
const raw = (id) => Buffer.from(`Subject: ${id}\r\n\r\nbody`);
const missing = () => Object.assign(new Error('missing'), { status: 404 });

function run(format = 'mbox', signal, dir = outputDir) {
  return dispatch(
    {
      method: 'tools/call',
      id: 1,
      params: {
        name: 'export',
        arguments: {
          target: 'conversation',
          conversationId: 'c',
          format,
          outputDir: dir,
        },
      },
    },
    { signal }
  );
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  scratch = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'oa-560-'))
  );
  outputDir = path.join(scratch, 'new');
  archive = path.join(outputDir, '2026-01-01_Thread_conversation.mbox');
  messages = [1, 2, 3, 4].map((n) => ({
    id: `m${n}`,
    subject: 'Thread',
    from: { emailAddress: { address: 'a@example.org', name: 'Alice' } },
    receivedDateTime: `2026-01-0${n}T00:00:00Z`,
    hasAttachments: n === 1,
  }));
  graph.callGraphAPI.mockReset().mockImplementation((_t, _m, _p, _b, query) => {
    const fields = query.$select.split(',');
    return Promise.resolve({
      value: messages.map((msg) =>
        Object.fromEntries(fields.map((field) => [field, msg[field]]))
      ),
    });
  });
  graph.callGraphAPIRaw
    .mockReset()
    .mockImplementation((_t, id) => Promise.resolve(raw(id)));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

test.each(['eml', 'mbox'])(
  '%s reads only the fields needed alongside the MIME',
  async (format) => {
    const result = await run(format);
    expect(result.content[0].text).toContain('**Subject**: Thread');
    expect(result.content[0].text).toContain(
      `Attachments are inside the .${format}`
    );
    expect(
      graph.callGraphAPI.mock.calls[0][4].$select.split(',').sort()
    ).toEqual([
      'from',
      'hasAttachments',
      'id',
      'receivedDateTime',
      ...(format === 'mbox' ? ['sentDateTime'] : []),
      'subject',
    ]);
  }
);

test('keeps the original bytes except for the missing date (#562, #587)', async () => {
  delete messages[2].from;
  delete messages[3].receivedDateTime;
  graph.callGraphAPIRaw
    .mockResolvedValueOnce(
      Buffer.from(
        'From start\r\nSubject: Café\r\n\r\nFrom one\n>From two\n',
        'latin1'
      )
    )
    .mockRejectedValueOnce(missing())
    .mockResolvedValueOnce(
      Buffer.from('Subject: three\n\nFrom déjà\n', 'latin1')
    )
    .mockResolvedValueOnce(Buffer.from('Subject: four\r\n\r\nlast'));
  const expected = Buffer.from(
    'From a@example.org Thu, 01 Jan 2026 00:00:00 +0000\n' +
      '>From start\r\nSubject: Café\r\n\r\n>From one\n>From two\n\n\n' +
      'From unknown@unknown.com Sat, 03 Jan 2026 00:00:00 +0000\n' +
      'Subject: three\n\n>From déjà\n\n\n' +
      'From a@example.org Thu, 01 Jan 1970 00:00:00 +0000\nSubject: four\r\n\r\nlast\n\n',
    'latin1'
  );
  const result = await run();
  expect(result._meta).toMatchObject({
    successful: 3,
    failed: 1,
    bytes: expected.length,
  });
  expect(fs.readFileSync(archive)).toEqual(expected);
});

test('only the mbox separator falls back to sent time, then the epoch', async () => {
  const sentDateTime = '2025-12-31T23:45:00-01:00';
  Object.assign(messages[0], { receivedDateTime: null, sentDateTime });
  Object.assign(messages[1], { receivedDateTime: 'bad', sentDateTime });
  Object.assign(messages[2], { receivedDateTime: '', sentDateTime: 'bad' });
  messages[3].sentDateTime = sentDateTime;
  const result = await run();
  const file = fs.readFileSync(result._meta.files[0], 'utf8');
  const entry = (id, date) => `From a@example.org ${date}\n${raw(id)}\n\n`;
  expect(file).toBe(
    entry('m4', 'Sun, 04 Jan 2026 00:00:00 +0000') +
      entry('m1', 'Thu, 01 Jan 2026 00:45:00 +0000') +
      entry('m2', 'Thu, 01 Jan 2026 00:45:00 +0000') +
      entry('m3', 'Thu, 01 Jan 1970 00:00:00 +0000')
  );
});

test('eml keeps undated messages last with unknown-date names', async () => {
  messages[0].receivedDateTime = 'bad';
  messages[1].receivedDateTime = '';
  const { files } = (await run('eml'))._meta;
  expect(files.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(
    ['m3', 'm4', 'm1', 'm2'].map((id) => raw(id).toString())
  );
  for (const file of files.slice(2)) {
    expect(path.basename(file)).toContain('unknown-date');
  }
});

function checkClosed() {
  const open = jest.spyOn(fs, 'openSync');
  const close = jest.spyOn(fs, 'closeSync');
  const exit = process.listeners('exit');
  return () => {
    const index = open.mock.calls.findIndex(([file]) => file === archive);
    expect(index).toBeGreaterThanOrEqual(0);
    const fd = open.mock.results[index].value;
    expect(close.mock.calls.filter(([closed]) => closed === fd)).toHaveLength(
      1
    );
    expect(process.listeners('exit')).toEqual(exit);
  };
}

function holdDownload() {
  let resume;
  const pending = new Promise((resolve) => {
    resume = resolve;
  });
  graph.callGraphAPIRaw.mockReturnValueOnce(pending);
  return resume;
}

test('the file grows in order while later downloads are pending', async () => {
  const closed = checkClosed();
  const first = holdDownload();
  const second = holdDownload();
  const third = holdDownload();
  const pending = run();
  await tick();
  const early = fs.existsSync(outputDir);
  const read = () =>
    fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8') : '';
  first(raw('m1'));
  await tick();
  const one = read();
  second(raw('m2'));
  await tick();
  const two = read();
  third(raw('m3'));
  const result = await pending;
  expect(early).toBe(false);
  expect(one).toContain('Subject: m1');
  expect(two).toContain(`${one}From `);
  expect(two).toContain('Subject: m2');
  expect(two).not.toContain('Subject: m4');
  expect(result._meta.successful).toBe(4);
  closed();
});

test('no downloads succeed, so no folder or file is created', async () => {
  graph.callGraphAPIRaw.mockRejectedValue(missing());
  const open = jest.spyOn(fs, 'openSync');
  expect((await run()).isError).toBe(true);
  expect(open.mock.calls.some(([file]) => file === archive)).toBe(false);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('short writes finish in a new private file when the name is taken', async () => {
  fs.mkdirSync(outputDir);
  fs.writeFileSync(archive, 'keep');
  const write = fs.writeSync;
  const spy = jest
    .spyOn(fs, 'writeSync')
    .mockImplementation((fd, data, offset, length) =>
      write(fd, data, offset, Math.min(3, length))
    );
  const result = await run();
  const [file] = result._meta.files;
  expect(file).toBe(archive.replace('.mbox', '-1.mbox'));
  expect(fs.readFileSync(archive, 'utf8')).toBe('keep');
  expect(fs.statSync(file).size).toBe(result._meta.bytes);
  expect(fs.readFileSync(file, 'utf8')).toContain('Subject: m4');
  if (process.platform !== 'win32') {
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(spy.mock.calls.length).toBeGreaterThan(4);
});

test('a full disk halfway through message two ends the export and removes the file', async () => {
  const closed = checkClosed();
  messages.push(...[5, 6, 7].map((n) => ({ ...messages[3], id: `m${n}` })));
  const write = fs.writeSync;
  let partial = false;
  let attempts = 0;
  jest.spyOn(fs, 'writeSync').mockImplementation((fd, data, offset, length) => {
    if (partial) {
      attempts++;
      throw Object.assign(new Error('private detail'), { code: 'ENOSPC' });
    }
    partial = data.includes('Subject: m2');
    return write(fd, data, offset, partial ? 4 : length);
  });
  const result = await run();
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(
    'Error exporting conversation (ENOSPC).\n\nNext step: Free some space, or choose an output folder on another disk, then retry.'
  );
  expect(attempts).toBe(1);
  // Only the four initial downloads and the next one can have started.
  expect(graph.callGraphAPIRaw.mock.calls.length).toBeLessThanOrEqual(5);
  closed();
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each([
  ['on close', false, false, 'EIO'],
  ['on close with a replacement', false, true, 'EIO'],
  ['during discard', true, false, 'ENOSPC'],
  ['during discard with a replacement', true, true, 'ENOSPC'],
])(
  'a close error %s preserves the original failure',
  async (_, failWrite, swap, code) => {
    const replacement = path.join(scratch, 'replacement');
    if (swap) fs.writeFileSync(replacement, 'keep');
    const close = fs.closeSync;
    const closed = checkClosed();
    if (failWrite) {
      jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('write'), { code: 'ENOSPC' });
      });
    }
    fs.closeSync.mockImplementationOnce((fd) => {
      close(fd);
      if (swap) fs.renameSync(replacement, archive);
      throw Object.assign(new Error('close'), { code: 'EIO' });
    });
    const result = await run();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      `Error exporting conversation (${code})`
    );
    expect(result.content[0].text).toContain('another disk');
    closed();
    if (swap) expect(fs.readFileSync(archive, 'utf8')).toBe('keep');
    else expect(fs.readdirSync(scratch)).toEqual([]);
  }
);

test('eleven open archives share one exit listener and discard only unfinished files', async () => {
  const before = process.listeners('exit');
  messages.length = 2;
  let stop;
  const held = new Promise((_, reject) => {
    stop = reject;
  });
  graph.callGraphAPIRaw.mockImplementation((_t, id) =>
    id === 'm2' ? held : Promise.resolve(raw(id))
  );
  const shared = path.join(scratch, 'threads');
  const pending = Array.from({ length: 11 }, () =>
    run('mbox', undefined, shared)
  );
  await tick();
  const opened = fs.readdirSync(shared).length;
  graph.callGraphAPIRaw.mockResolvedValue(raw('complete'));
  const complete = await run();
  const listeners = process
    .listeners('exit')
    .filter((fn) => !before.includes(fn));
  for (const fn of listeners) fn();
  const left = fs.readdirSync(scratch);
  stop(cancelledError());
  await Promise.all(pending);
  expect(opened).toBe(11);
  expect(listeners).toHaveLength(1);
  expect(left).toEqual(['new']);
  expect(fs.statSync(complete._meta.files[0]).size).toBe(complete._meta.bytes);
  expect(process.listeners('exit')).toEqual(before);
});

test('a replacement survives a folder swap between downloads', async () => {
  const closed = checkClosed();
  graph.callGraphAPIRaw.mockResolvedValueOnce(raw('m1'));
  const second = holdDownload();
  const pending = run();
  await tick();
  const moved = path.join(scratch, 'moved');
  fs.renameSync(outputDir, moved);
  fs.mkdirSync(outputDir);
  fs.writeFileSync(archive, 'replacement');
  second(raw('m2'));
  expect((await pending).isError).toBe(true);
  closed();
  expect(fs.readFileSync(archive, 'utf8')).toBe('replacement');
  expect(fs.statSync(path.join(moved, path.basename(archive))).size).toBe(0);
});

test.each(['cancel', 'exit'])(
  '%s while awaiting the last download discards the archive',
  async (reason) => {
    const closed = checkClosed();
    const before = process.listeners('exit');
    messages.length = 2;
    graph.callGraphAPIRaw.mockResolvedValueOnce(raw('m1'));
    const second = holdDownload();
    const controller = new AbortController();
    const pending = run('mbox', controller.signal);
    await tick();
    const started = fs.existsSync(archive);
    if (reason === 'exit') {
      // Only run the cleanup registered by this call, not Jest's handlers.
      for (const fn of process.listeners('exit')) {
        if (!before.includes(fn)) fn();
      }
    }
    const gone = !fs.existsSync(outputDir);
    controller.abort();
    second(Promise.reject(cancelledError()));
    const result = await pending;
    expect(started).toBe(true);
    expect(gone).toBe(reason === 'exit');
    expect(result.isError).toBe(true);
    closed();
    expect(fs.readdirSync(scratch)).toEqual([]);
  }
);

test('without file IDs, cancellation must still leave a replacement alone', async () => {
  const stat = fs.fstatSync;
  jest
    .spyOn(fs, 'fstatSync')
    .mockImplementation((...args) => Object.assign(stat(...args), { ino: 0n }));
  graph.callGraphAPIRaw.mockResolvedValueOnce(raw('m1'));
  const second = holdDownload();
  const controller = new AbortController();
  const pending = run('mbox', controller.signal);
  await tick();
  fs.renameSync(archive, path.join(scratch, 'moved'));
  fs.writeFileSync(archive, 'replacement');
  controller.abort();
  second(Promise.reject(cancelledError()));
  expect((await pending).isError).toBe(true);
  expect(fs.readFileSync(archive, 'utf8')).toBe('replacement');
  expect(fs.statSync(path.join(scratch, 'moved')).size).toBe(0);
});
