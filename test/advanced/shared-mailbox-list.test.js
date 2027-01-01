/**
 * The message list of `access-shared-mailbox` (#509): it is one page, so it
 * says when there may be more, and one odd subject can't break the table.
 */
const { handleAccessSharedMailbox } = require('../../advanced');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { rowCells, shownText } = require('../helpers/markdown-cells');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

require('../helpers/shared-mailbox').enableSharedMailbox();

const NEXT = 'https://graph.microsoft.com/v1.0/users/x/messages?$skip=25';

const message = (over = {}) => ({
  id: 'm1',
  subject: 'Hello',
  from: { emailAddress: { name: 'Alice', address: 'alice@example.com' } },
  receivedDateTime: '2026-01-15T10:00:00Z',
  isRead: true,
  hasAttachments: false,
  ...over,
});

async function list(messages, { nextLink, ...args } = {}) {
  callGraphAPI.mockResolvedValueOnce({ id: 'inbox-id' }).mockResolvedValueOnce({
    value: messages,
    ...(nextLink && { '@odata.nextLink': nextLink }),
  });
  const result = await handleAccessSharedMailbox({
    sharedMailbox: 'shared@example.com',
    ...args,
  });
  expect(result.isError).toBeUndefined();
  return { text: result.content[0].text, meta: result._meta };
}

const firstRow = (text) =>
  text.split('\n').find((line) => line.startsWith('| 1 |'));

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('test_token');
});

afterEach(() => {
  console.error.mockRestore();
});

describe('more emails than the page holds', () => {
  const page = [
    message(),
    message({ id: 'm2', receivedDateTime: '2026-01-14T09:30:00Z' }),
  ];

  test.each(['minimal', 'standard', 'full'])(
    '%s: the text and _meta say there may be more, and how to reach them',
    async (outputVerbosity) => {
      const { text, meta } = await list(page, {
        nextLink: NEXT,
        outputVerbosity,
      });

      expect(meta).toMatchObject({ count: 2, hasMore: true });
      expect(text).toContain('There may be more emails.');
      expect(text).toContain('raise `count` (up to 50)');
      expect(text).toContain('`search-emails`');
      expect(text).toContain('`receivedBefore: "2026-01-14T09:30:00Z"`');
      expect(text).not.toContain(NEXT);
    }
  );

  test.each([50, 80])(
    'count %i is already the maximum, so it is not suggested',
    async (count) => {
      const { text } = await list(page, { nextLink: NEXT, count });
      expect(text).toContain('There may be more emails.');
      expect(text).not.toContain('raise `count`');
      expect(text).toContain('`receivedBefore: "2026-01-14T09:30:00Z"`');
    }
  );

  test('without a next page nothing is claimed', async () => {
    const { text, meta } = await list(page);
    expect(meta.hasMore).toBe(false);
    expect(text).not.toMatch(/more emails/i);
  });

  test('a page whose last email has no date gives no date', async () => {
    const { text } = await list([message({ receivedDateTime: null })], {
      nextLink: NEXT,
    });
    expect(text).toContain('There may be more emails.');
    expect(text).not.toMatch(/receivedBefore: "(null|undefined)"/);
  });
});

describe('odd subjects and senders', () => {
  test.each(['minimal', 'standard', 'full'])(
    '%s: an email without a subject says so',
    async (outputVerbosity) => {
      for (const subject of [null, undefined, '']) {
        const { text } = await list([message({ subject })], {
          outputVerbosity,
        });
        expect(text).toContain('(no subject)');
        expect(text).not.toMatch(/undefined|null/);
      }
    }
  );

  test.each(['Q1 | Q2', 'x\\| y', 'x\\\\| y', '|', 'end\\', 'a\nb | c'])(
    'the subject and sender name %j stay in their cells',
    async (value) => {
      const { text } = await list([
        message({
          subject: value,
          bodyPreview: value,
          from: { emailAddress: { name: value, address: 'a@example.com' } },
        }),
      ]);
      const shown = value.replaceAll('\n', ' ');
      for (const cells of Object.values(rowCells(firstRow(text)))) {
        expect(cells).toHaveLength(6);
        expect(cells.slice(1, 3).map(shownText)).toEqual([shown, shown]);
        expect(cells[4]).toBe('Y');
        expect(shownText(cells[5])).toBe(shown);
      }
    }
  );

  test('a long subject is cut before it is escaped', async () => {
    const subject = `${'x'.repeat(39)}| ${'y'.repeat(20)}`;
    const { text } = await list([message({ subject, hasAttachments: true })]);
    for (const cells of Object.values(rowCells(firstRow(text)))) {
      expect(cells[1]).toBe(`${'x'.repeat(39)}|... 📎`);
    }
  });
});

describe('an empty page', () => {
  test('with a next page does not claim there are no emails', async () => {
    const { text, meta } = await list([], { nextLink: NEXT });
    expect(text).not.toMatch(/No emails found/);
    expect(text).toContain('There may be more emails.');
    expect(text).toContain('raise `count` (up to 50)');
    expect(text).toContain('`search-emails`');
    expect(text).not.toContain('receivedBefore');
    expect(meta).toMatchObject({ count: 0, hasMore: true });
  });

  test('without one says none were found', async () => {
    const { text, meta } = await list([]);
    expect(text).toContain('No emails found in shared@example.com/inbox.');
    expect(text).not.toContain('There may be more');
    expect(meta).toMatchObject({ count: 0, hasMore: false });
  });
});

describe('the folder reported with `folderId`', () => {
  const read = async (folder, messages, args = {}) => {
    callGraphAPI
      .mockResolvedValueOnce(folder)
      .mockResolvedValueOnce({ value: messages });
    const result = await handleAccessSharedMailbox({
      sharedMailbox: 'shared@example.com',
      folderId: 'AAMk-vendors',
      ...args,
    });
    expect(callGraphAPI).toHaveBeenCalledTimes(2);
    return { text: result.content[0].text, folder: result._meta.folder };
  };

  test.each([{}, { folder: 'archive' }])(
    'is the name Graph gave (%j)',
    async (args) => {
      const { text, folder } = await read(
        { id: 'AAMk-vendors', displayName: 'Vendors' },
        [message()],
        args
      );
      expect(folder).toBe('Vendors');
      expect(text).toContain('**Folder**: Vendors |');
    }
  );

  test('is the ID when Graph gave no name', async () => {
    const { text, folder } = await read({ id: 'AAMk-vendors' }, [message()]);
    expect(folder).toBe('AAMk-vendors');
    expect(text).toContain('**Folder**: AAMk-vendors |');
  });

  test('is named when it is empty too', async () => {
    const { text, folder } = await read(
      { id: 'AAMk-vendors', displayName: 'Vendors' },
      []
    );
    expect(folder).toBe('Vendors');
    expect(text).toContain('No emails found in shared@example.com/Vendors.');
  });
});
