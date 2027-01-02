/** Export replies should match the files on disk and the IDs covered (#563). */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { tokenStorage } = require('../../auth');
const { callGraphAPI } = require('../../utils/graph-api');
const { expectNothingLive, message, run } = require('../helpers/received-text');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');

useScratchTmpdir();
let outputDir;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
});
afterEach(() => jest.restoreAllMocks());

function mailbox(attachments) {
  callGraphAPI.mockImplementation((_token, _method, endpoint) => {
    const [, , id, list] = endpoint.split('/');
    if (id === 'missing') {
      return Promise.reject(Object.assign(new Error('gone'), { status: 404 }));
    }
    if (list) return Promise.resolve({ value: attachments[id] });
    return Promise.resolve(
      message({ id, hasAttachments: Object.hasOwn(attachments, id) })
    );
  });
}

const file = (name) => ({
  '@odata.type': '#microsoft.graph.fileAttachment',
  name,
  contentBytes: Buffer.from('note').toString('base64'),
});
const item = (name) => ({
  '@odata.type': '#microsoft.graph.itemAttachment',
  name,
});

test('a single message lists both names on disk after a clash', async () => {
  mailbox({ m: [file('note.txt'), file('note.txt')] });
  const { text, meta } = await run('export', { id: 'm', outputDir });
  const names = fs
    .readdirSync(outputDir)
    .filter((name) => name.endsWith('.txt'));
  expect(names).toHaveLength(2);
  for (const name of names) expect(text).toContain(`- \`${name}\``);
  expect(text).toContain(`Saved in \`${outputDir}\``);
  expect(meta.attachmentsSaved).toBe(2);
  expect(meta.attachmentPaths.slice().sort()).toEqual(
    names.sort().map((name) => path.join(outputDir, name))
  );
});

test('only the first 50 saved names appear, with every path in metadata', async () => {
  mailbox({ m: Array.from({ length: 52 }, (_, i) => file(`note-${i}.txt`)) });
  const { text, meta } = await run('export', { id: 'm', outputDir });
  expect(text).toContain('note-49.txt');
  expect(text).not.toContain('note-50.txt');
  expect(text).toContain('- ... and 2 more');
  expect(meta.attachmentsSaved).toBe(52);
  expect(meta.attachmentPaths).toHaveLength(52);
  expect(meta.attachmentPaths.every((p) => fs.existsSync(p))).toBe(true);
});

describe.each(['csv', 'json'])('%s batch', (format) => {
  const batch = (emailIds) =>
    run('export', {
      target: 'messages',
      emailIds,
      outputDir,
      format,
      includeAttachments: true,
    });

  test('a missing attachment list is reported, an empty one is valid', async () => {
    mailbox({ a: null, b: [] });
    const { text, meta } = await batch(['a', 'b']);
    expect(meta.attachmentErrors).toMatchObject([{ emailId: 'a' }]);
    expect(text).toContain('attachment list');
    expect(text).toContain('Next step:');
  });

  test('lists ten skipped names with IDs and keeps every pair in metadata', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `item-${i}`);
    mailbox({ a: [item('Forwarded')], b: names.map(item) });
    const { text, meta } = await batch(['a', 'b']);
    expect(meta.attachmentsSkipped).toEqual([
      { emailId: 'a', name: 'Forwarded' },
      ...names.map((name) => ({ emailId: 'b', name })),
    ]);
    expect(text).toContain('> - ID `a`: `Forwarded`');
    for (const name of names.slice(0, 9)) {
      expect(text).toContain(`> - ID \`b\`: \`${name}\``);
    }
    expect(text).not.toContain('item-9');
    expect(text).toContain('> - ... and 2 more');
  });

  test('metadata keeps the full names even when the display clips them', async () => {
    const names = ['A', 'B'].map((suffix) => 'x'.repeat(200) + suffix);
    mailbox({ a: names.map(item) });
    const { text, meta } = await batch(['a']);
    expect(meta.attachmentsSkipped.map((entry) => entry.name)).toEqual(names);
    expect(text).not.toContain(names[0]);
  });

  test('a skipped name stays on one quoted line after the table', async () => {
    mailbox({ a: [item('Re: `x`\n> - | ![icon](image) |')] });
    const { text } = await batch(['a', 'a']);
    expect(text).toContain('> - ID `a`: ``Re: `x` > - | ![icon](image) |``\n');
    expectNothingLive(text);
    expect(text).toMatch(
      /\| Total Size \| [^\n]+\n\| Attachments Saved \| 0 \|/
    );
  });

  test('the limit counts a failed message without claiming it was saved', async () => {
    mailbox({});
    const { text, meta } = await batch([
      'missing',
      ...Array.from({ length: 100 }, (_, i) => `m${i}`),
    ]);
    expect(meta).toMatchObject({ successful: 99, failed: 1 });
    expect(text).toContain(
      'This call covered the first 100 of 101 requested messages'
    );
    expect(text).toContain('Export the remaining 1 ID in another call.');
  });
});
